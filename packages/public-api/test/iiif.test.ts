import {
  addCollectionWork,
  listIiifCollectionMembers,
  updateCollection,
  type Database,
  type FileSetRole,
  type FileSetStatus,
  rowsOf,
  upsertDerivative,
  type IiifManifestSource,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import type { ModsRecord } from '@cdl/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_BASE_PATH } from '../src/index.js';
import { buildCollection, buildManifest, thumbnail } from '../src/iiif/build.js';
import { PRESENTATION_CONTENT_TYPE, type Collection, type Manifest } from '../src/iiif/schemas.js';
import { actor, addCollection, addWork, appFor, expectResponse, MISSING_ID } from './support.js';

/**
 * Slice S7 (build plan §6.13): IIIF Presentation 3 manifests and collections from PGlite through
 * the real Hono app, checked against the committed OpenAPI document. File sets are inserted in
 * SQL, as ingest (S5b) will leave them: role, rank, status, pyramid key and pixel size.
 */

const EDGE = 'd111111abcdef8.cloudfront.net';

let t: TestDatabase;
let db: Database;
let app: ReturnType<typeof appFor>;
const ids: Record<string, string> = {};

function get(path: string, headers: Record<string, string> = { 'x-forwarded-host': EDGE }) {
  return app.request(
    `https://abc123.execute-api.us-east-1.amazonaws.com${PUBLIC_BASE_PATH}${path}`,
    {
      headers,
    },
  );
}

let fileSetCount = 0;
async function addFileSet(
  workId: string,
  options: {
    rank: number;
    label?: string;
    width?: number;
    height?: number;
    role?: FileSetRole;
    status?: FileSetStatus;
    pyramid?: boolean;
  },
): Promise<string> {
  fileSetCount += 1;
  const result = await db.execute(sql`
    insert into file_sets (work_id, role, rank, accession_number, label, width, height, pyramid_key, status)
    values (${workId}::uuid, ${options.role ?? 'A'}, ${options.rank}, ${`FS-${fileSetCount}`},
      ${options.label ?? null}, ${options.width ?? 2000}, ${options.height ?? 1500},
      ${options.pyramid === false ? null : `pyramids/fs-${fileSetCount}.tif`}, ${options.status ?? 'complete'})
    returning id::text as id
  `);
  const [row] = rowsOf<{ id: string }>(result);
  if (row === undefined) throw new Error('insert returned no row');
  return row.id;
}

async function setRepresentative(workId: string, fileSetId: string): Promise<void> {
  await db.execute(
    sql`update works set representative_file_set_id = ${fileSetId}::uuid where id = ${workId}::uuid`,
  );
}

const LETTER: ModsRecord = {
  titleInfo: [
    { nonSort: 'The', title: 'Flatirons', subTitle: 'from Chautauqua Park' },
    { type: 'alternative', title: 'Boulder Flatirons' },
  ],
  name: [
    { type: 'personal', namePart: 'Smith, Jane, 1850-1920', role: ['pht', 'aut'] },
    { type: 'corporate', namePart: 'Boulder Camera' },
  ],
  typeOfResource: ['still image'],
  genre: [{ value: 'Photographs' }],
  originInfo: { dateCreated: '1898', place: ['Boulder (Colo.)'], publisher: ['Camera Co.'] },
  language: ['eng', 'ger'],
  physicalDescription: { extent: ['1 photograph'], form: [{ value: 'glass plate negative' }] },
  abstract: ['View of the Flatirons.'],
  note: [{ value: '<script>alert(1)</script>' }, { type: 'provenance', value: 'Gift of A.' }],
  subject: [
    { kind: 'topic', value: 'Mountains' },
    { kind: 'geographic', value: 'Boulder (Colo.)' },
  ],
  relatedItem: [{ type: 'host', title: 'Boulder photographs' }],
  identifier: [{ type: 'local', value: 'neg-0001' }],
  location: { physicalLocation: 'Special Collections' },
  accessCondition: [
    {
      type: 'use and reproduction',
      uri: 'https://creativecommons.org/licenses/by/4.0/',
      value: 'Credit CU Boulder Libraries.',
    },
    { type: 'restriction on access', value: 'Open for research.' },
  ],
};

beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  app = appFor(() => db);

  ids['letter'] = await addWork(db, 'M-letter', LETTER);
  await db.execute(sql`update works set behavior = 'paged' where id = ${ids['letter']}::uuid`);
  ids['page2'] = await addFileSet(ids['letter'], {
    rank: 2,
    label: 'Verso',
    width: 1200,
    height: 1600,
  });
  ids['page1'] = await addFileSet(ids['letter'], {
    rank: 1,
    label: 'Recto',
    width: 1200,
    height: 1600,
  });
  ids['page3'] = await addFileSet(ids['letter'], { rank: 3, width: 200, height: 100 });
  await addFileSet(ids['letter'], { rank: 4, status: 'processing' });
  await addFileSet(ids['letter'], { rank: 5, pyramid: false });
  await addFileSet(ids['letter'], { rank: 0, role: 'P' });
  await setRepresentative(ids['letter'], ids['page2']);

  ids['bare'] = await addWork(db, 'M-bare', { titleInfo: [{ title: 'Bare' }] });
  ids['bareImage'] = await addFileSet(ids['bare'], { rank: 1, width: 300, height: 120 });
  ids['noImages'] = await addWork(db, 'M-no-images', { titleInfo: [{ title: 'No images' }] });
  await addFileSet(ids['noImages'], { rank: 1, status: 'failed' });
  ids['private'] = await addWork(
    db,
    'M-private',
    { titleInfo: [{ title: 'Private' }] },
    {
      visibility: 'private',
    },
  );
  await addFileSet(ids['private'], { rank: 1 });
  ids['draft'] = await addWork(
    db,
    'M-draft',
    { titleInfo: [{ title: 'Draft' }] },
    {
      published: false,
    },
  );
  await addFileSet(ids['draft'], { rank: 1 });

  const shown = await addCollection(db, 'shown');
  const hidden = await addCollection(db, 'hidden', { published: false });
  ids['shown'] = shown.id;
  ids['hidden'] = hidden.id;
  for (const [key, position] of [
    ['bare', 1],
    ['private', 2],
    ['noImages', 3],
    ['letter', 4],
    ['draft', 5],
  ] as const) {
    await addCollectionWork(db, shown.id, ids[key] ?? '', position, actor);
  }
  await addCollectionWork(db, hidden.id, ids['letter'] ?? '', undefined, actor);
  await updateCollection(
    db,
    shown.id,
    1,
    { description: 'Photographs of Boulder.', representativeWorkId: ids['letter'] ?? null },
    actor,
  );
});

afterAll(async () => {
  await t.close();
});

describe('GET /iiif/manifests/{id}', () => {
  let manifest: Manifest;
  let response: Response;
  beforeAll(async () => {
    response = await get(`/iiif/manifests/${ids['letter']}`);
    manifest = await expectResponse<Manifest>(
      response.clone(),
      `/iiif/manifests/${ids['letter']}`,
      200,
    );
  });
  const base = `https://${EDGE}`;
  const manifestId = () => `${base}/api/v1/iiif/manifests/${ids['letter']}`;

  it('answers JSON-LD with the Presentation 3 profile, cached 5 minutes', () => {
    expect(response.headers.get('content-type')).toBe(PRESENTATION_CONTENT_TYPE);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(manifest['@context']).toBe('http://iiif.io/api/presentation/3/context.json');
    expect(manifest.type).toBe('Manifest');
  });

  it('takes every id from the forwarded host (CloudFront), not the API host', () => {
    expect(manifest.id).toBe(manifestId());
    expect(JSON.stringify(manifest)).not.toContain('execute-api');
  });

  it('has one canvas per complete access image with a pyramid, in rank order', () => {
    expect(manifest.items.map((canvas) => canvas.id)).toEqual([
      `${manifestId()}/canvas/${ids['page1']}`,
      `${manifestId()}/canvas/${ids['page2']}`,
      `${manifestId()}/canvas/${ids['page3']}`,
    ]);
    expect(manifest.items.map((canvas) => canvas.label)).toEqual([
      { none: ['Recto'] },
      { none: ['Verso'] },
      { none: ['3'] },
    ]);
  });

  it('paints each canvas with its image service (Image API 3.0, level 2)', () => {
    const [first] = manifest.items;
    const service = `${base}/iiif/3/${ids['page1']}`;
    expect(first).toMatchObject({ width: 1200, height: 1600 });
    expect(first?.items[0]?.items[0]).toEqual({
      id: `${first?.id}/page/image`,
      type: 'Annotation',
      motivation: 'painting',
      target: first?.id,
      body: {
        id: `${service}/full/max/0/default.jpg`,
        type: 'Image',
        format: 'image/jpeg',
        width: 1200,
        height: 1600,
        service: [{ id: service, type: 'ImageService3', profile: 'level2' }],
      },
    });
  });

  it('uses the representative image as the thumbnail, at most 300 px without upscaling', () => {
    expect(manifest.thumbnail?.[0]?.id).toBe(
      `${base}/iiif/3/${ids['page2']}/full/!300,300/0/default.jpg`,
    );
    expect(manifest.items[2]?.thumbnail?.[0]?.id).toBe(
      `${base}/iiif/3/${ids['page3']}/full/max/0/default.jpg`,
    );
  });

  it.each([
    [1200, 1600, '!300,300'],
    [300, 300, 'max'],
    [200, 100, 'max'],
    [300, 1200, '!300,300'],
    [274, 1380, ',300'],
    [1500, 289, '300,'],
    [553, 1467, '!300,300'],
  ])('asks for a %i × %i thumbnail at %s, a size that is never refused', (width, height, size) => {
    const id = '01a1a833-3515-7000-8000-000000000000';
    expect(thumbnail(base, { id, width, height }).id).toBe(
      `${base}/iiif/3/${id}/full/${size}/0/default.jpg`,
    );
  });

  it('carries behavior, navDate, rights and the required statement', () => {
    expect(manifest.label).toEqual({ none: ['The Flatirons: from Chautauqua Park'] });
    expect(manifest.summary).toEqual({ none: ['View of the Flatirons.'] });
    expect(manifest.behavior).toEqual(['paged']);
    expect(manifest.navDate).toBe('1898-01-01T00:00:00Z');
    expect(manifest.rights).toBe('http://creativecommons.org/licenses/by/4.0/');
    expect(manifest.requiredStatement).toEqual({
      label: { en: ['Rights'] },
      value: { none: ['Credit CU Boulder Libraries.'] },
    });
  });

  it('shows the MODS record as metadata, with relator and rights labels from the coded terms', () => {
    const metadata: Record<string, string[] | undefined> = Object.fromEntries(
      manifest.metadata.map((entry) => [entry.label['en']?.[0] ?? '', entry.value['none']]),
    );
    expect(metadata).toEqual({
      'Alternative title': ['Boulder Flatirons'],
      Name: ['Smith, Jane, 1850-1920 (photographer, author)', 'Boulder Camera'],
      'Date created': ['1898'],
      Publisher: ['Camera Co.'],
      'Place of origin': ['Boulder (Colo.)'],
      Type: ['still image'],
      Genre: ['Photographs'],
      Subject: ['Mountains'],
      Place: ['Boulder (Colo.)'],
      Language: ['English', 'German'],
      Extent: ['1 photograph'],
      Form: ['glass plate negative'],
      Note: ['<span>&lt;script&gt;alert(1)&lt;/script&gt;</span>', 'provenance: Gift of A.'],
      'Part of': ['Boulder photographs'],
      'Physical location': ['Special Collections'],
      Identifier: ['M-letter', 'neg-0001 (local)'],
      Collection: ['Collection shown'],
      Rights: ['Attribution 4.0 International (CC BY 4.0)'],
      Access: ['Open for research.'],
    });
  });

  it('links the work record and its public collections only', () => {
    expect(manifest.seeAlso).toEqual([
      expect.objectContaining({ id: `${base}/api/v1/works/${ids['letter']}`, type: 'Dataset' }),
    ]);
    expect(manifest.partOf).toEqual([
      {
        id: `${base}/api/v1/iiif/collections/${ids['shown']}`,
        type: 'Collection',
        label: { none: ['Collection shown'] },
      },
    ]);
  });

  it('leaves out optional properties the record does not have', async () => {
    const path = `/iiif/manifests/${ids['bare']}`;
    const bare = await expectResponse<Manifest>(await get(path), path, 200);
    expect(Object.keys(bare).sort()).toEqual(
      [
        '@context',
        'id',
        'type',
        'label',
        'metadata',
        'thumbnail',
        'seeAlso',
        'partOf',
        'items',
      ].sort(),
    );
    expect(bare.metadata).toEqual([
      { label: { en: ['Identifier'] }, value: { none: ['M-bare'] } },
      { label: { en: ['Collection'] }, value: { none: ['Collection shown'] } },
    ]);
    expect(bare.thumbnail?.[0]?.id).toMatch(/\/full\/max\/0\/default\.jpg$/);
  });

  it('answers 404 alike for private, unpublished, image-less and missing works', async () => {
    for (const id of [ids['private'], ids['draft'], ids['noImages'], MISSING_ID]) {
      const body = await expectResponse<{ type: string }>(
        await get(`/iiif/manifests/${id}`),
        '/iiif/manifests/{id}',
        404,
      );
      expect(body.type).toBe('urn:cdl:problem:not-found');
    }
    await expectResponse(await get('/iiif/manifests/not-a-uuid'), '/iiif/manifests/{id}', 400);
  });

  it('falls back to the request host when X-Forwarded-Host is absent or malformed', async () => {
    for (const headers of [{}, { 'x-forwarded-host': 'evil.example/path?x' }]) {
      const body = (await (
        await get(`/iiif/manifests/${ids['bare']}`, headers)
      ).json()) as Manifest;
      expect(body.id).toBe(
        `https://abc123.execute-api.us-east-1.amazonaws.com/api/v1/iiif/manifests/${ids['bare']}`,
      );
    }
  });
});

describe('GET /iiif/collections/{id}', () => {
  it('lists public member works with images, in collection order, with thumbnails', async () => {
    const path = `/iiif/collections/${ids['shown']}`;
    const response = await get(path);
    expect(response.headers.get('content-type')).toBe(PRESENTATION_CONTENT_TYPE);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    const collection = await expectResponse<Collection>(response, path, 200);
    const base = `https://${EDGE}`;
    expect(collection).toMatchObject({
      '@context': 'http://iiif.io/api/presentation/3/context.json',
      id: `${base}/api/v1/iiif/collections/${ids['shown']}`,
      type: 'Collection',
      label: { none: ['Collection shown'] },
      summary: { none: ['Photographs of Boulder.'] },
      thumbnail: [{ id: `${base}/iiif/3/${ids['page2']}/full/!300,300/0/default.jpg` }],
      seeAlso: [{ id: `${base}/api/v1/collections/${ids['shown']}`, type: 'Dataset' }],
    });
    expect(collection.items).toEqual([
      {
        id: `${base}/api/v1/iiif/manifests/${ids['bare']}`,
        type: 'Manifest',
        label: { none: ['Bare'] },
        thumbnail: [
          expect.objectContaining({
            id: `${base}/iiif/3/${ids['bareImage']}/full/max/0/default.jpg`,
          }),
        ],
      },
      expect.objectContaining({
        id: `${base}/api/v1/iiif/manifests/${ids['letter']}`,
        label: { none: ['The Flatirons: from Chautauqua Park'] },
      }),
    ]);
  });

  it('answers 404 for unpublished and missing collections', async () => {
    for (const id of [ids['hidden'], MISSING_ID]) {
      await expectResponse(await get(`/iiif/collections/${id}`), '/iiif/collections/{id}', 404);
    }
  });

  it('pages members by position, then id', async () => {
    const first = await listIiifCollectionMembers(db, ids['shown'] ?? '', { limit: 1 });
    expect(first.items.map((m) => m.id)).toEqual([ids['bare']]);
    expect(first.hasMore).toBe(true);
    const last = first.items[0];
    const second = await listIiifCollectionMembers(db, ids['shown'] ?? '', {
      limit: 1,
      after: last && { position: last.position, id: last.id },
    });
    expect(second.items.map((m) => m.id)).toEqual([ids['letter']]);
    expect(second.hasMore).toBe(false);
  });
});

describe('snapshots', () => {
  // Fixed ids, so the files are stable; the integration tests run the official presentation
  // validator over the same shapes on a deployed stage.
  const origin = 'https://d111111abcdef8.cloudfront.net';
  const source: IiifManifestSource = {
    id: '0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d',
    accessionNumber: 'COU-PH-0001',
    title: 'The Flatirons: from Chautauqua Park',
    workType: 'image',
    behavior: 'paged',
    yearStart: 1898,
    yearEnd: 1898,
    mods: LETTER,
    updatedAt: '2026-10-09T12:00:00.000Z',
    thumbnail: { id: '0199c5a4-7e1f-7c3a-9d2e-000000000002', width: 250, height: 180 },
    collections: [
      { id: '0199c5a4-7e1f-7c3a-9d2e-0000000000c1', slug: 'boulder', title: 'Boulder' },
    ],
    canvases: [
      {
        kind: 'image',
        id: '0199c5a4-7e1f-7c3a-9d2e-000000000001',
        fileSetId: '0199c5a4-7e1f-7c3a-9d2e-000000000001',
        label: 'Recto',
        width: 1200,
        height: 1600,
      },
      {
        kind: 'image',
        id: '0199c5a4-7e1f-7c3a-9d2e-000000000002',
        fileSetId: '0199c5a4-7e1f-7c3a-9d2e-000000000002',
        label: null,
        width: 250,
        height: 180,
      },
    ],
    renderings: [],
    relatorLabels: { pht: 'photographer', aut: 'author' },
    rightsLabels: {
      'http://creativecommons.org/licenses/by/4.0/': 'Attribution 4.0 International (CC BY 4.0)',
    },
  };

  it('manifest', async () => {
    await expect(`${JSON.stringify(buildManifest(origin, source), null, 2)}\n`).toMatchFileSnapshot(
      '__snapshots__/iiif-manifest.json',
    );
  });

  it('collection', async () => {
    const collection = buildCollection(
      origin,
      {
        id: '0199c5a4-7e1f-7c3a-9d2e-0000000000c1',
        title: 'Boulder',
        description: 'Photographs of Boulder.',
        updatedAt: '2026-10-09T12:00:00.000Z',
        thumbnail: { id: '0199c5a4-7e1f-7c3a-9d2e-000000000001', width: 1200, height: 1600 },
      },
      [
        {
          id: source.id,
          title: source.title,
          position: 1,
          thumbnail: { id: '0199c5a4-7e1f-7c3a-9d2e-000000000002', width: 250, height: 180 },
        },
      ],
    );
    await expect(`${JSON.stringify(collection, null, 2)}\n`).toMatchFileSnapshot(
      '__snapshots__/iiif-collection.json',
    );
  });
});

describe('canvases by media kind (S16)', () => {
  const manifestOf = async (id: string) =>
    expectResponse<Manifest>(await get(`/iiif/manifests/${id}`), '/iiif/manifests/{id}', 200);

  it('keeps image manifests byte-identical once finalize records the media kind', async () => {
    const before = await (await get(`/iiif/manifests/${ids['letter']}`)).text();
    await db.execute(
      sql`update file_sets set media_kind = 'image' where work_id = ${ids['letter']}::uuid`,
    );
    expect(await (await get(`/iiif/manifests/${ids['letter']}`)).text()).toBe(before);
  });

  it("gives a PDF one canvas per finished page, at the page's image, after earlier images", async () => {
    const work = await addWork(db, 'M-pdf', { titleInfo: [{ title: 'Diary' }] });
    const image = await addFileSet(work, { rank: 1, width: 800, height: 600 });
    // The PDF's own pyramid is its cover: the thumbnail, not a canvas.
    const pdf = await addFileSet(work, { rank: 2, width: 2550, height: 3300 });
    await db.execute(sql`update file_sets set media_kind = 'pdf' where id = ${pdf}::uuid`);
    const pages: string[] = [];
    for (const [seq, status] of [
      [2, 'complete'],
      [1, 'complete'],
      [3, 'pending'],
    ] as const) {
      const page = await upsertDerivative(db, {
        fileSetId: pdf,
        kind: 'page',
        seq,
        key: `pyramids/page-${seq}.tif`,
        width: 2550,
        height: 3300 + seq,
        label: `p. ${seq}`,
        status,
      });
      pages[seq] = page.id;
    }
    await setRepresentative(work, pdf);

    const manifest = await manifestOf(work);
    const base = `https://${EDGE}`;
    expect(manifest.items.map((canvas) => [canvas.id.split('/').at(-1), canvas.height])).toEqual([
      [image, 600],
      [pages[1], 3301],
      [pages[2], 3302],
    ]);
    const body = manifest.items[1]?.items[0]?.items[0]?.body;
    expect(body?.type === 'Image' && body.service[0]?.id).toBe(`${base}/iiif/3/${pages[1]}`);
    expect(manifest.items[1]?.label).toEqual({ none: ['p. 1'] });
    expect(manifest.thumbnail?.[0]?.service[0]?.id).toBe(`${base}/iiif/3/${pdf}`);
  });

  it('gives a document work its PDFs as renderings and reads it as a book', async () => {
    const work = await addWork(db, 'M-book', { titleInfo: [{ title: 'Ledger' }] });
    const pdfs: string[] = [];
    for (const rank of [1, 2]) {
      const pdf = await addFileSet(work, {
        rank,
        label: `Volume ${rank}`,
        width: 2550,
        height: 3300,
      });
      await db.execute(sql`update file_sets set media_kind = 'pdf' where id = ${pdf}::uuid`);
      await upsertDerivative(db, {
        fileSetId: pdf,
        kind: 'page',
        seq: 1,
        key: `pyramids/book-${rank}.tif`,
        width: 2550,
        height: 3300,
        label: 'p. 1',
        status: 'complete',
      });
      await upsertDerivative(db, {
        fileSetId: pdf,
        kind: 'download',
        key: `media/aa/bb/${pdf}/FS ${rank}.pdf`,
        mime: 'application/pdf',
        status: 'complete',
      });
      pdfs.push(pdf);
    }
    await db.execute(sql`update works set work_type = 'document' where id = ${work}::uuid`);
    await db.execute(sql`select rebuild_work_document(${work}::uuid)`);

    const manifest = await manifestOf(work);
    const base = `https://${EDGE}`;
    expect(manifest.behavior).toEqual(['paged']);
    expect(manifest.items).toHaveLength(2);
    expect(manifest.rendering).toEqual([
      {
        id: `${base}/media/aa/bb/${pdfs[0]}/FS%201.pdf`,
        type: 'Text',
        label: { en: ['PDF: Volume 1'] },
        format: 'application/pdf',
      },
      {
        id: `${base}/media/aa/bb/${pdfs[1]}/FS%202.pdf`,
        type: 'Text',
        label: { en: ['PDF: Volume 2'] },
        format: 'application/pdf',
      },
    ]);
    // Image works have no rendering and keep their own behavior.
    const letter = await manifestOf(ids['letter'] ?? '');
    expect(letter.rendering).toBeUndefined();
  });
});

describe('video and audio canvases (S16c)', () => {
  const base = `https://${EDGE}`;
  const manifestOf = async (id: string) =>
    expectResponse<Manifest>(await get(`/iiif/manifests/${id}`), '/iiif/manifests/{id}', 200);

  /** A finished video or audio file set with its stream, as S16b's steps leave it. */
  async function addStream(
    workId: string,
    options: {
      rank: number;
      kind: 'video' | 'audio';
      label?: string;
      durationMs?: number;
      streamStatus?: 'pending' | 'complete' | 'failed';
      captions?: string[];
    },
  ) {
    const video = options.kind === 'video';
    const id = await addFileSet(workId, {
      rank: options.rank,
      ...(options.label !== undefined ? { label: options.label } : {}),
      width: 640,
      height: 360,
      pyramid: video,
    });
    await db.execute(sql`
      update file_sets set media_kind = ${options.kind}, duration_ms = ${options.durationMs ?? 5000}
      where id = ${id}::uuid`);
    await upsertDerivative(db, {
      fileSetId: id,
      kind: 'hls',
      key: `media/${id}/hls/index.m3u8`,
      width: video ? 1280 : null,
      height: video ? 720 : null,
      durationMs: options.durationMs ?? 5000,
      status: options.streamStatus ?? 'complete',
    });
    for (const language of options.captions ?? []) {
      await upsertDerivative(db, {
        fileSetId: id,
        kind: 'captions',
        language,
        key: `media/${id}/captions/${language}.vtt`,
        status: 'complete',
      });
    }
    return id;
  }

  it('gives each finished stream a canvas with its running time, in rank order with images', async () => {
    const work = await addWork(db, 'M-av', { titleInfo: [{ title: 'Oral history' }] });
    const audio = await addStream(work, { rank: 3, kind: 'audio', durationMs: 12_345 });
    const video = await addStream(work, {
      rank: 2,
      kind: 'video',
      label: 'Reel 1',
      captions: ['es', 'en'],
    });
    const image = await addFileSet(work, { rank: 1, width: 800, height: 600 });
    await addStream(work, { rank: 4, kind: 'video', streamStatus: 'pending' });
    await addStream(work, { rank: 5, kind: 'audio', streamStatus: 'failed' });

    const manifest = await manifestOf(work);
    const id = `${base}/api/v1/iiif/manifests/${work}`;
    expect(manifest.items.map((canvas) => canvas.id)).toEqual([
      `${id}/canvas/${image}`,
      `${id}/canvas/${video}`,
      `${id}/canvas/${audio}`,
    ]);
    const [, reel, sound] = manifest.items;
    const poster = `${base}/iiif/3/${video}`;
    expect(reel).toEqual({
      id: `${id}/canvas/${video}`,
      type: 'Canvas',
      label: { none: ['Reel 1'] },
      width: 1280,
      height: 720,
      duration: 5,
      thumbnail: [expect.objectContaining({ id: `${poster}/full/!300,300/0/default.jpg` })],
      placeholderCanvas: {
        id: `${id}/canvas/${video}/placeholder`,
        type: 'Canvas',
        width: 640,
        height: 360,
        items: [
          {
            id: `${id}/canvas/${video}/placeholder/page`,
            type: 'AnnotationPage',
            items: [
              {
                id: `${id}/canvas/${video}/placeholder/page/image`,
                type: 'Annotation',
                motivation: 'painting',
                target: `${id}/canvas/${video}/placeholder`,
                body: {
                  id: `${poster}/full/max/0/default.jpg`,
                  type: 'Image',
                  format: 'image/jpeg',
                  width: 640,
                  height: 360,
                  service: [{ id: poster, type: 'ImageService3', profile: 'level2' }],
                },
              },
            ],
          },
        ],
      },
      items: [
        {
          id: `${id}/canvas/${video}/page`,
          type: 'AnnotationPage',
          items: [
            {
              id: `${id}/canvas/${video}/page/video`,
              type: 'Annotation',
              motivation: 'painting',
              body: {
                id: `${base}/media/${video}/hls/index.m3u8`,
                type: 'Video',
                format: 'application/vnd.apple.mpegurl',
                width: 1280,
                height: 720,
                duration: 5,
              },
              target: `${id}/canvas/${video}`,
            },
          ],
        },
      ],
      annotations: [
        {
          id: `${id}/canvas/${video}/captions`,
          type: 'AnnotationPage',
          items: ['en', 'es'].map((language) => ({
            id: `${id}/canvas/${video}/captions/${language}`,
            type: 'Annotation',
            motivation: 'supplementing',
            body: {
              id: `${base}/media/${video}/captions/${language}.vtt`,
              type: 'Text',
              format: 'text/vtt',
              language,
              label: { en: [language === 'en' ? 'Captions (English)' : 'Captions (Spanish)'] },
            },
            target: `${id}/canvas/${video}`,
          })),
        },
      ],
    });
    // Audio: a running time, no frame size, poster or captions.
    expect(Object.keys(sound ?? {}).sort()).toEqual(
      ['duration', 'id', 'items', 'label', 'type'].sort(),
    );
    expect(sound?.duration).toBe(12.345);
    expect(sound?.items[0]?.items[0]?.body).toEqual({
      id: `${base}/media/${audio}/hls/index.m3u8`,
      type: 'Sound',
      format: 'application/vnd.apple.mpegurl',
      duration: 12.345,
    });
    expect(manifest.thumbnail?.[0]?.service[0]?.id).toBe(`${base}/iiif/3/${image}`);
  });

  it("uses a video's poster as the work's thumbnail", async () => {
    const work = await addWork(db, 'M-video', { titleInfo: [{ title: 'Reel' }] });
    const video = await addStream(work, { rank: 1, kind: 'video' });
    const manifest = await manifestOf(work);
    expect(manifest.items).toHaveLength(1);
    expect(manifest.thumbnail?.[0]?.service[0]?.id).toBe(`${base}/iiif/3/${video}`);
  });

  it('has a manifest without a thumbnail for audio alone, and lists it in collections', async () => {
    const work = await addWork(db, 'M-audio', { titleInfo: [{ title: 'Interview' }] });
    await addStream(work, { rank: 1, kind: 'audio' });
    const manifest = await manifestOf(work);
    expect(manifest.items[0]?.items[0]?.items[0]?.body.type).toBe('Sound');
    expect('thumbnail' in manifest).toBe(false);

    const collection = await addCollection(db, 'sounds');
    await addCollectionWork(db, collection.id, work, 1, actor);
    const path = `/iiif/collections/${collection.id}`;
    const listed = await expectResponse<Collection>(await get(path), path, 200);
    expect(listed.items).toEqual([
      {
        id: `${base}/api/v1/iiif/manifests/${work}`,
        type: 'Manifest',
        label: { none: ['Interview'] },
      },
    ]);
  });

  it('has no manifest for a video whose stream is not finished', async () => {
    const work = await addWork(db, 'M-unfinished', { titleInfo: [{ title: 'Reel' }] });
    await addStream(work, { rank: 1, kind: 'video', streamStatus: 'pending' });
    await expectResponse(await get(`/iiif/manifests/${work}`), '/iiif/manifests/{id}', 404);
  });

  it('snapshot', async () => {
    const source: IiifManifestSource = {
      id: '0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9e',
      accessionNumber: 'COU-AV-0001',
      title: 'Commencement, 1962',
      workType: 'video',
      behavior: null,
      yearStart: 1962,
      yearEnd: 1962,
      mods: { titleInfo: [{ title: 'Commencement, 1962' }], typeOfResource: ['moving image'] },
      updatedAt: '2026-10-11T12:00:00.000Z',
      thumbnail: { id: '0199c5a4-7e1f-7c3a-9d2e-000000000011', width: 1920, height: 1080 },
      collections: [],
      canvases: [
        {
          kind: 'video',
          id: '0199c5a4-7e1f-7c3a-9d2e-000000000011',
          fileSetId: '0199c5a4-7e1f-7c3a-9d2e-000000000011',
          label: 'Reel 1',
          width: 1920,
          height: 1080,
          durationMs: 754_320,
          stream: 'media/01/99/c5/a4/0199c5a4-7e1f-7c3a-9d2e-000000000011/hls/index.m3u8',
          captions: [
            {
              language: 'en',
              key: 'media/01/99/c5/a4/0199c5a4-7e1f-7c3a-9d2e-000000000011/captions/en.vtt',
            },
          ],
          poster: { id: '0199c5a4-7e1f-7c3a-9d2e-000000000011', width: 1920, height: 1080 },
        },
        {
          kind: 'audio',
          id: '0199c5a4-7e1f-7c3a-9d2e-000000000012',
          fileSetId: '0199c5a4-7e1f-7c3a-9d2e-000000000012',
          label: null,
          width: null,
          height: null,
          durationMs: 61_000,
          stream: 'media/01/99/c5/a4/0199c5a4-7e1f-7c3a-9d2e-000000000012/hls/index.m3u8',
          captions: [],
          poster: null,
        },
      ],
      renderings: [],
      relatorLabels: {},
      rightsLabels: {},
    };
    await expect(
      `${JSON.stringify(buildManifest('https://d111111abcdef8.cloudfront.net', source), null, 2)}\n`,
    ).toMatchFileSnapshot('__snapshots__/iiif-manifest-av.json');
  });
});
