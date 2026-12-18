import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  DescribeStateMachineCommand,
  ListExecutionsCommand,
  SFNClient,
  TestStateCommand,
} from '@aws-sdk/client-sfn';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jpeg2000, multiPageTiff, pyramidTiff } from '../../packages/ingest/test/image-fixtures.js';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import {
  cleanUpIngest,
  uploadAndValidate,
  uploadValidBatch,
  waitForProcessing,
} from './support/ingest.js';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S16h done-when (ADR 0037) against a deployed stage: a run-scoped batch of image works
 * with JPEG 2000 access files (a 12-megapixel JP2, a JPX, a 16-bit gray codestream, and a JP2
 * wider than the pyramid's largest edge, decoded one resolution level down) and TIFFs (five pages,
 * and a pyramid TIFF that is one image) pyramids them, serves their tiles through CloudFront and
 * gives the multi-page TIFF a canvas per page in a manifest that passes the presentation
 * validator; a corrupt JP2 fails its row; the pyramid function logged its memory within the
 * 3008 MB budget; approving again is a no-op. A second batch with a HEIC and a Canon raw access
 * file stays invalid with messages that name the formats. Everything the run created is deleted
 * afterwards (`CDL_KEEP_RUN=1` keeps it).
 */

const stage = stageUnderTest();
const run = `img${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const TIFF_PAGES = 5;
const MEMORY_BUDGET_MB = Math.round(3008 * 0.85);

const sfn = new SFNClient(awsClientConfig);
const logs = new CloudWatchLogsClient(awsClientConfig);
let session: AdminApiSession;
let stateMachineArn: string;
let edge: string;
const batchIds: string[] = [];

interface Batch {
  id: string;
  status: string;
  version: number;
  okCount: number;
  errorCount: number;
}
interface Rows {
  items: {
    row: number;
    status: string;
    errors: { code: string; message: string }[];
    workId: string | null;
  }[];
}
interface FileSetBody {
  id: string;
  mime: string | null;
  mediaKind: string | null;
  pageCount: number | null;
  width: number | null;
  height: number | null;
  hasImage: boolean;
}
interface Manifest {
  items: { label: { none: string[] }; items: { items: { body: Body }[] }[] }[];
}
interface Body {
  service: { id: string }[];
}

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  const [ingest, edgeOutputs] = await Promise.all([
    stackOutputs(stage, 'Ingest'),
    stackOutputs(stage, 'Edge'),
  ]);
  stateMachineArn = required(ingest, 'IngestStateMachineArn');
  edge = `https://${required(edgeOutputs, 'DistributionDomainName')}`;
  await session.db.execute(sql`select 1`);
}, 180_000);

afterAll(async () => {
  if (process.env['CDL_KEEP_RUN'] === '1') {
    console.log(`kept run ${run}: batches ${batchIds.join(', ')}`);
  } else {
    await cleanUpIngest(session, run, batchIds);
  }
  await session.close();
}, 600_000);

const HEADER = 'work_accession_number,file_accession_number,filename,role,label,titleInfo.title';

/** The colour of the middle of a IIIF tile region: [r, g, b]. */
async function colourOf(url: string): Promise<number[]> {
  const response = await fetchWithRetry(url);
  expect(response.status, url).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/jpeg');
  const { dominant } = await sharp(new Uint8Array(await response.arrayBuffer())).stats();
  return [dominant.r, dominant.g, dominant.b];
}

describe('more image formats on the deployed stack', () => {
  let batch: Batch;
  let finished: Batch;
  let rows: Rows['items'];
  const work = (n: number) => rows[n]?.workId ?? '';
  const startedAt = Date.now();
  const fileSetOf = async (n: number) => {
    const list = (await session.call('viewer', 'GET', `/works/${work(n)}/file-sets`)).json() as {
      items: FileSetBody[];
    };
    const [fileSet] = list.items;
    if (fileSet === undefined) throw new Error(`no file set for row ${n}`);
    return fileSet;
  };

  it('processes the batch: JPEG 2000 and TIFFs complete, the corrupt JP2 fails', async () => {
    const jp2 = await jpeg2000({ width: 4000, height: 3000 });
    const corrupt = new Uint8Array(await jpeg2000({ width: 64, height: 48, levels: 3 }));
    corrupt.fill(7, 140, corrupt.length - 2);
    const colours = [
      { r: 200, g: 20, b: 20 },
      { r: 20, g: 200, b: 20 },
      { r: 20, g: 20, b: 200 },
      { r: 200, g: 200, b: 20 },
      { r: 20, g: 200, b: 200 },
    ];
    batch = await uploadValidBatch(
      session,
      run,
      batchIds,
      [
        HEADER,
        `${run}-J1,${run}-JF1,map.jp2,A,,A 12-megapixel JP2`,
        `${run}-J2,${run}-JF2,plate.jpx,A,,A JPX`,
        `${run}-J3,${run}-JF3,scan.j2c,A,,A 16-bit gray codestream`,
        `${run}-J4,${run}-JF4,panorama.jp2,A,,A JP2 wider than a pyramid`,
        `${run}-T1,${run}-TF1,book.tif,A,,A ${TIFF_PAGES}-page TIFF`,
        `${run}-T2,${run}-TF2,pyramid.tif,A,,A pyramid TIFF`,
        `${run}-J5,${run}-JF5,broken.jp2,A,,A corrupt JP2`,
      ].join('\r\n'),
      {
        'map.jp2': ['image/jp2', jp2],
        'plate.jpx': ['image/jpx', await jpeg2000({ width: 640, height: 480, format: 'jpx' })],
        'scan.j2c': [
          'application/octet-stream',
          await jpeg2000({ width: 800, height: 600, channels: 1, bits: 16, format: 'j2c' }),
        ],
        'panorama.jp2': ['image/jp2', await jpeg2000({ width: 32000, height: 800 })],
        'book.tif': ['image/tiff', await multiPageTiff(1200, 1600, colours)],
        'pyramid.tif': ['image/tiff', await pyramidTiff(3000, 2000)],
        'broken.jp2': ['image/jp2', corrupt],
      },
    );
    const approved = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${batch.version}"`,
    });
    expect(approved.status, approved.text).toBe(200);
    finished = await waitForProcessing<Batch>(session, batch.id, 900_000);
    expect(finished).toMatchObject({ status: 'completed_with_errors', okCount: 6, errorCount: 1 });
    rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    expect(rows.map((r) => [r.status, r.errors[0]?.code])).toEqual([
      ['completed', undefined],
      ['completed', undefined],
      ['completed', undefined],
      ['completed', undefined],
      ['completed', undefined],
      ['completed', undefined],
      ['failed', 'image-unreadable'],
    ]);
  }, 1_200_000);

  it('pyramids JPEG 2000 masters and serves their tiles through CloudFront', async () => {
    for (const [n, mime, width, height] of [
      [0, 'image/jp2', 4000, 3000],
      [1, 'image/jpx', 640, 480],
      [2, 'image/j2c', 800, 600],
      // Decoded at 16,000 x 400 and reduced to the 15,000 px edge.
      [3, 'image/jp2', 15000, 375],
    ] as const) {
      const fileSet = await fileSetOf(n);
      expect(fileSet).toMatchObject({ mime, mediaKind: 'image', hasImage: true, width, height });
      const info = await fetchWithRetry(`${edge}/iiif/3/${fileSet.id}/info.json`);
      expect(info.status).toBe(200);
      expect(await info.json()).toMatchObject({ width, height });
    }
    // Red on the left half of the map, blue on the right.
    const map = (await fileSetOf(0)).id;
    const [r1 = 0, , b1 = 0] = await colourOf(
      `${edge}/iiif/3/${map}/0,0,512,512/256,/0/default.jpg`,
    );
    expect(r1).toBeGreaterThan(150);
    expect(b1).toBeLessThan(80);
    const [r2 = 0, , b2 = 0] = await colourOf(
      `${edge}/iiif/3/${map}/3488,2488,512,512/256,/0/default.jpg`,
    );
    expect(r2).toBeLessThan(80);
    expect(b2).toBeGreaterThan(150);
  });

  it('logged the JPEG 2000 decodes, one level down for the panorama, within the memory budget', async () => {
    const pyramidLogs = `/cdl-${stage}/lambda/ingest-pyramid`;
    const ids = await Promise.all([0, 1, 2, 3].map(async (n) => (await fileSetOf(n)).id));
    const events: { message: string; fileSetId: string; reduction?: number; maxRssMb?: number }[] =
      [];
    for (const deadline = Date.now() + 180_000; ;) {
      events.length = 0;
      let token: string | undefined;
      do {
        const page = await logs.send(
          new FilterLogEventsCommand({
            logGroupName: pyramidLogs,
            startTime: startedAt - 60_000,
            filterPattern: `{ $.batchId = "${batch.id}" && ($.message = "JPEG 2000 decoded" || $.message = "Pyramid built") }`,
            nextToken: token,
          }),
        );
        for (const event of page.events ?? []) {
          events.push(JSON.parse(event.message ?? '{}') as (typeof events)[number]);
        }
        token = page.nextToken;
      } while (token !== undefined);
      if (events.filter((e) => e.message === 'Pyramid built').length >= 6) break;
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    const decoded = events.filter((e) => e.message === 'JPEG 2000 decoded');
    expect(decoded.map((e) => [ids.indexOf(e.fileSetId), e.reduction]).sort()).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 1],
    ]);
    const peak = Math.max(
      ...events.filter((e) => e.message === 'Pyramid built').map((e) => e.maxRssMb ?? 0),
    );
    console.log(`pyramids: peak RSS ${peak} MB`);
    expect(peak).toBeLessThanOrEqual(MEMORY_BUDGET_MB);
  }, 300_000);

  it('pages the multi-page TIFF and keeps the pyramid TIFF one image', async () => {
    const book = await fileSetOf(4);
    expect(book).toMatchObject({
      mime: 'image/tiff',
      mediaKind: 'image',
      pageCount: TIFF_PAGES,
      hasImage: true,
      width: 1200,
      height: 1600,
    });
    const pages = (
      await session.call('viewer', 'GET', `/works/${work(4)}/file-sets/${book.id}/pages`)
    ).json() as { items: { id: string; seq: number; label: string; status: string }[] };
    expect(pages.items.map((p) => [p.seq, p.label, p.status])).toEqual(
      Array.from({ length: TIFF_PAGES }, (_, i) => [i + 1, `p. ${i + 1}`, 'complete']),
    );
    // Page 2 is green, page 3 blue: each page is its own directory's pyramid.
    const [, g2 = 0] = await colourOf(
      `${edge}/iiif/3/${pages.items[1]?.id ?? ''}/full/128,/0/default.jpg`,
    );
    expect(g2).toBeGreaterThan(150);
    const [, , b3 = 0] = await colourOf(
      `${edge}/iiif/3/${pages.items[2]?.id ?? ''}/full/128,/0/default.jpg`,
    );
    expect(b3).toBeGreaterThan(150);

    expect(await fileSetOf(5)).toMatchObject({ pageCount: null, width: 3000, height: 2000 });
    const [steps] = rowsOf<{ status: string }>(
      await session.db.execute(sql`
        select s.status from file_set_steps s
        join file_sets f on f.id = s.file_set_id
        where f.work_id = ${work(5)}::uuid and s.step = 'pages'`),
    );
    expect(steps?.status).toBe('skipped');
  });

  it('serves a manifest with a canvas per TIFF page that passes the presentation validator', async () => {
    for (const n of [0, 4]) {
      const current = await session.call('viewer', 'GET', `/works/${work(n)}`);
      const version = (current.json() as { version: number }).version;
      const published = await session.call('editor', 'PATCH', `/works/${work(n)}`, {
        ifMatch: `"${version}"`,
        body: { published: true, visibility: 'public' },
      });
      expect(published.status, published.text).toBe(200);
    }
    const url = `${edge}/api/v1/iiif/manifests/${work(4)}`;
    const manifest = (await (await fetchWithRetry(url)).json()) as Manifest;
    expect(manifest.items.map((c) => c.label.none[0])).toEqual(
      Array.from({ length: TIFF_PAGES }, (_, i) => `p. ${i + 1}`),
    );
    const last = manifest.items.at(-1)?.items[0]?.items[0]?.body.service[0]?.id ?? '';
    const info = await fetchWithRetry(`${last}/info.json`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ width: 1200, height: 1600 });

    const validator = spawnSync(
      join(import.meta.dirname, '..', '..', 'scripts', 'presentation-validator.sh'),
      [url, `${edge}/api/v1/iiif/manifests/${work(0)}`],
      { encoding: 'utf8', timeout: 600_000 },
    );
    expect(validator.status, `${validator.stdout}\n${validator.stderr}`).toBe(0);
  }, 900_000);

  it('routes TIFFs to the TIFF split, and many pages to RenderPages (TestState)', async () => {
    const machine = await sfn.send(new DescribeStateMachineCommand({ stateMachineArn }));
    const definition = JSON.parse(machine.definition ?? '{}') as {
      States: Record<string, { ItemProcessor?: { States: Record<string, unknown> } }>;
    };
    const child = definition.States['ProcessFileSets']?.ItemProcessor?.States ?? {};
    const nextOf = (state: string) => async (input: object) =>
      (
        await sfn.send(
          new TestStateCommand({
            definition: JSON.stringify(child[state]),
            input: JSON.stringify(input),
          }),
        )
      ).nextState;
    const mediaKind = nextOf('MediaKind');
    const tiff = { mime: { mime: 'image/tiff' } };
    expect(await mediaKind({ role: 'A', workType: 'image', results: tiff })).toBe('SplitTiff');
    expect(
      await mediaKind({ role: 'A', workType: 'image', results: { mime: { mime: 'image/jp2' } } }),
    ).toBe('Pyramid');
    expect(await mediaKind({ role: 'A', workType: 'image' })).toBe('Pyramid');
    expect(await mediaKind({ role: 'P', workType: 'image', results: tiff })).toBe('Finalize');
    const tiffPages = nextOf('TiffPages');
    expect(await tiffPages({ results: { pages: { pageCount: 5 } } })).toBe('RenderPages');
    expect(await tiffPages({ results: { pages: { pageCount: 1 } } })).toBe('Pyramid');
  });

  it('treats approving again as a no-op', async () => {
    const again = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${finished.version}"`,
    });
    expect(again.status, again.text).toBe(200);
    expect(again.json()).toMatchObject({
      status: 'completed_with_errors',
      version: finished.version,
    });
    const { executions } = await sfn.send(new ListExecutionsCommand({ stateMachineArn }));
    expect((executions ?? []).filter((e) => e.name?.startsWith(batch.id))).toHaveLength(1);
  });
});

describe('refused image formats on the deployed stack', () => {
  it('keeps HEIC and camera raw access files out with messages that name them', async () => {
    const padded = (head: number[]) => {
      const bytes = new Uint8Array(4100);
      bytes.set(head);
      return bytes;
    };
    // An ISO-BMFF `ftyp` box of brand heic, and a TIFF header with Canon's CR marker.
    const heic = padded([
      0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66,
      0x31, 0x68, 0x65, 0x69, 0x63,
    ]);
    const cr2 = padded([0x49, 0x49, 0x2a, 0x00, 0x10, 0, 0, 0, 0x43, 0x52, 0x02, 0x00]);
    const batch = await uploadAndValidate<Batch>(
      session,
      run,
      batchIds,
      [
        HEADER,
        `${run}-H1,${run}-HF1,phone.heic,A,,A HEIC photo`,
        `${run}-H2,${run}-HF2,camera.cr2,A,,A camera raw`,
        `${run}-H2,${run}-HF3,raw.cr2,P,,`,
      ].join('\r\n'),
      {
        'phone.heic': ['image/heic', heic],
        'camera.cr2': ['image/x-canon-cr2', cr2],
        'raw.cr2': ['image/x-canon-cr2', cr2],
      },
    );
    expect(batch.status).toBe('invalid');
    const rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    const messages = rows.map((r) =>
      r.errors.filter((e) => e.code === 'mime-not-allowed').map((e) => e.message),
    );
    expect(messages[0]?.[0]).toMatch(
      /it is HEIC \(image\/heic\): keep it as a preservation \(P\) file and add a JPEG or TIFF access copy/,
    );
    expect(messages[1]?.[0]).toMatch(
      /it is Canon CR2 camera raw \(image\/x-canon-cr2\): keep it as a preservation \(P\) file/,
    );
    // The same raw file as a preservation file is fine.
    expect(messages[2]).toEqual([]);
  }, 300_000);
});
