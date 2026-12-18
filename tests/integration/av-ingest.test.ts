import {
  DescribeStateMachineCommand,
  ListExecutionsCommand,
  SFNClient,
  TestStateCommand,
} from '@aws-sdk/client-sfn';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captionsKey, hlsPrefix } from '../../packages/iiif-image/src/pairtree.js';
import { openAdminApiSession, required, type AdminApiSession } from './support/admin-api.js';
import { cleanUpIngest, uploadValidBatch, waitForProcessing } from './support/ingest.js';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S16b done-when (ADR 0033) against a deployed stage: a batch of the fixture MP4 (with a
 * WebVTT caption file), the fixture WAV and a corrupt MP4 runs through probe → MediaConvert
 * (`.sync`) → collect → poster and ends `completed_with_errors` (the corrupt MP4 fails
 * `media-unreadable`); the HLS playlists and segments and the caption track play through
 * CloudFront with CORS from the public site's origin; the video's poster serves `info.json`;
 * approving again starts nothing; TestState checks the stream Choices. Slice S16c: once
 * published, the video's and the audio's manifests carry their streams, running time, poster and
 * caption track (ADR 0035), and pass the official presentation validator.
 *
 * Batch, works and objects are run-scoped (`it…` accession numbers) and deleted afterwards. On
 * demo and share the session signs in the existing staff (no throwaway users).
 */

const stage = stageUnderTest();
const run = `it${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const fixtures = join(import.meta.dirname, '..', '..', 'packages', 'ingest', 'test', 'fixtures');
const read = (name: string) => new Uint8Array(readFileSync(join(fixtures, name)));

const sfn = new SFNClient(awsClientConfig);
let session: AdminApiSession;
let stateMachineArn: string;
let distribution: string;
/** The public site's origin where the stage has one (demo, share), else any other origin. */
let siteOrigin: string;
const batchIds: string[] = [];

interface Batch {
  id: string;
  status: string;
  version: number;
  rowCount: number;
  okCount: number;
  errorCount: number;
}
interface Rows {
  items: {
    row: number;
    status: string;
    errors: { code: string; message: string }[];
    workId: string | null;
    fileSetId: string | null;
  }[];
}

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  const [ingest, edge, site] = await Promise.all([
    stackOutputs(stage, 'Ingest'),
    stackOutputs(stage, 'Edge'),
    stackOutputs(stage, 'PublicSite').catch(() => undefined),
  ]);
  stateMachineArn = required(ingest, 'IngestStateMachineArn');
  distribution = required(edge, 'DistributionDomainName');
  siteOrigin = new URL(site?.['PublicSiteUrl'] ?? 'https://example.org/').origin;
}, 180_000);

afterAll(async () => {
  await cleanUpIngest(session, run, batchIds);
  await session.close();
}, 300_000);

const HEADER =
  'work_accession_number,file_accession_number,filename,role,label,captions,work_type,titleInfo.title';

/** `https://<distribution>/media/...` of a media-bucket key. */
const mediaUrl = (key: string) => `https://${distribution}/${key}`;

describe('video and audio through the IngestBatch workflow (S16b)', () => {
  let batch: Batch;
  let finished: Batch;
  let rows: Rows['items'];

  it('streams the fixture MP4 and WAV and fails a corrupt MP4', async () => {
    batch = await uploadValidBatch<Batch>(
      session,
      run,
      batchIds,
      [
        HEADER,
        `${run}-V,${run}-V1,film.mp4,A,Reel 1,film.vtt,video,S16b test pattern`,
        `${run}-A,${run}-A1,tone.wav,A,,,audio,S16b test tone`,
        `${run}-C,${run}-C1,corrupt.mp4,A,,,video,S16b corrupt MP4`,
      ].join('\r\n'),
      {
        'film.mp4': ['video/mp4', read('tiny.mp4')],
        'film.vtt': ['text/vtt', read('tiny.vtt')],
        'tone.wav': ['audio/wav', read('tiny.wav')],
        'corrupt.mp4': ['video/mp4', read('corrupt.mp4')],
      },
    );
    const approved = await session.call('editor', 'POST', `/batches/${batch.id}/approve`, {
      ifMatch: `"${batch.version}"`,
    });
    expect(approved.status, approved.text).toBe(200);
    finished = await waitForProcessing<Batch>(session, batch.id, 900_000);
    rows = ((await session.call('viewer', 'GET', `/batches/${batch.id}/rows`)).json() as Rows)
      .items;
    expect(
      rows.map((r) => [r.status, r.errors.map((e) => e.code)]),
      JSON.stringify(rows),
    ).toEqual([
      ['completed', []],
      ['completed', []],
      ['failed', ['media-unreadable']],
    ]);
    expect(finished).toMatchObject({ status: 'completed_with_errors', okCount: 2, errorCount: 1 });
  }, 960_000);

  it('records media facts, the stream and the caption track', async () => {
    const sets = rowsOf<{
      id: string;
      media_kind: string;
      duration_ms: number | null;
      pyramid_key: string | null;
      kinds: string | null;
    }>(
      await session.db.execute(sql`
        select f.id, f.media_kind, f.duration_ms, f.pyramid_key,
               (select string_agg(d.kind || ':' || d.status, ',' order by d.kind)
                from file_set_derivatives d where d.file_set_id = f.id) as kinds
        from file_sets f join works w on w.id = f.work_id
        where w.accession_number like ${`${run}%`} and f.status = 'complete'
        order by f.accession_number`),
    );
    expect(
      sets.map((f) => [f.media_kind, f.duration_ms !== null, f.pyramid_key !== null, f.kinds]),
    ).toEqual([
      ['audio', true, false, 'hls:complete'],
      ['video', true, true, 'captions:complete,hls:complete'],
    ]);
    const files = (
      await session.call('viewer', 'GET', `/works/${rows[0]?.workId ?? ''}/file-sets`)
    ).json() as { items: { mediaKind: string; durationMs: number; delivery: object }[] };
    const videoId = rows[0]?.fileSetId ?? '';
    expect(files.items[0]).toMatchObject({
      mediaKind: 'video',
      durationMs: 5000,
      delivery: {
        hls: `/${hlsPrefix(videoId)}index.m3u8`,
        captions: [{ language: 'en', path: `/${captionsKey(videoId, 'en')}` }],
      },
    });
  });

  it('plays the HLS stream and captions through CloudFront, with CORS for the public site', async () => {
    const videoId = rows[0]?.fileSetId ?? '';
    const audioId = rows[1]?.fileSetId ?? '';
    const get = (url: string) => fetchWithRetry(url, { headers: { origin: siteOrigin } });
    for (const id of [videoId, audioId]) {
      const main = await get(mediaUrl(`${hlsPrefix(id)}index.m3u8`));
      expect(main.status).toBe(200);
      expect(main.headers.get('access-control-allow-origin')).toBe('*');
      const playlist = await main.text();
      expect(playlist).toMatch(/^#EXTM3U/);
      // The first rendition, and its first segment.
      const rendition = playlist.split('\n').find((line) => line.endsWith('.m3u8')) ?? '';
      const media = await get(mediaUrl(`${hlsPrefix(id)}${rendition}`));
      expect(media.status).toBe(200);
      const segment = (await media.text()).split('\n').find((line) => /\.(ts|aac)$/.test(line));
      const bytes = await get(mediaUrl(`${hlsPrefix(id)}${segment ?? ''}`));
      expect(bytes.status).toBe(200);
      expect((await bytes.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    }
    const captions = await get(mediaUrl(captionsKey(videoId, 'en')));
    expect(captions.status).toBe(200);
    expect(captions.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
    expect(await captions.text()).toMatch(/^WEBVTT\n/);
  });

  it("serves the video's poster as its own IIIF image", async () => {
    const info = await fetchWithRetry(
      `https://${distribution}/iiif/3/${rows[0]?.fileSetId ?? ''}/info.json`,
    );
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ width: 640, height: 360 });
  });

  it('publishes video and audio canvases that pass the presentation validator (S16c)', async () => {
    const [video, audio] = [rows[0], rows[1]];
    for (const row of [video, audio]) {
      const read = await session.call('viewer', 'GET', `/works/${row?.workId ?? ''}`);
      const published = await session.call('editor', 'PATCH', `/works/${row?.workId ?? ''}`, {
        ifMatch: `"${(read.json() as { version: number }).version}"`,
        body: { published: true, visibility: 'public' },
      });
      expect(published.status, published.text).toBe(200);
    }
    const manifestUrl = (row: typeof video) =>
      `https://${distribution}/api/v1/iiif/manifests/${row?.workId ?? ''}`;
    interface AvManifest {
      thumbnail?: unknown[];
      items: {
        duration: number;
        width?: number;
        placeholderCanvas?: unknown;
        items: { items: { body: { id: string; type: string; format: string } }[] }[];
        annotations?: { items: { body: { id: string; language: string } }[] }[];
      }[];
    }
    const film = (await (await fetchWithRetry(manifestUrl(video))).json()) as AvManifest;
    const [reel] = film.items;
    expect(reel?.duration).toBeCloseTo(5, 0);
    expect(reel?.width).toBe(640);
    expect(reel?.placeholderCanvas).toBeDefined();
    expect(reel?.items[0]?.items[0]?.body).toMatchObject({
      id: mediaUrl(`${hlsPrefix(video?.fileSetId ?? '')}index.m3u8`),
      type: 'Video',
      format: 'application/vnd.apple.mpegurl',
    });
    expect(reel?.annotations?.[0]?.items[0]?.body).toMatchObject({
      id: mediaUrl(captionsKey(video?.fileSetId ?? '', 'en')),
      language: 'en',
    });
    const tone = (await (await fetchWithRetry(manifestUrl(audio))).json()) as AvManifest;
    expect(tone.items[0]?.items[0]?.items[0]?.body.type).toBe('Sound');
    expect(tone.thumbnail).toBeUndefined();

    const validator = spawnSync(
      join(import.meta.dirname, '..', '..', 'scripts', 'presentation-validator.sh'),
      [manifestUrl(video), manifestUrl(audio)],
      { encoding: 'utf8', timeout: 600_000 },
    );
    expect(validator.status, `${validator.stdout}\n${validator.stderr}`).toBe(0);
  }, 900_000);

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

  it('sends video and audio access files to the stream steps (TestState)', async () => {
    const machine = await sfn.send(new DescribeStateMachineCommand({ stateMachineArn }));
    const definition = JSON.parse(machine.definition ?? '{}') as {
      States: Record<string, { ItemProcessor?: { States: Record<string, unknown> } }>;
    };
    const child = definition.States['ProcessFileSets']?.ItemProcessor?.States ?? {};
    const next = async (state: string, input: object) =>
      (
        await sfn.send(
          new TestStateCommand({
            definition: JSON.stringify(child[state]),
            input: JSON.stringify(input),
          }),
        )
      ).nextState;
    expect(await next('MediaKind', { role: 'A', workType: 'video' })).toBe('Probe');
    expect(await next('MediaKind', { role: 'A', workType: 'audio' })).toBe('Probe');
    expect(await next('MediaKind', { role: 'P', workType: 'video' })).toBe('Finalize');
    expect(await next('NeedsPoster', { workType: 'video' })).toBe('Poster');
    expect(await next('NeedsPoster', { workType: 'audio' })).toBe('Finalize');
  });
});
