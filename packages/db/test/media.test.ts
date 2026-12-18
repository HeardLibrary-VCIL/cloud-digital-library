import { eq, sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ensurePages,
  fileSetDerivatives,
  fileSets,
  fileSetSteps,
  findDerivative,
  getDerivative,
  listDerivatives,
  listPages,
  MIGRATIONS_FOLDER,
  pageProgress,
  rowsOf,
  settlePage,
  upsertDerivative,
  uuidv7,
  works,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/** S16a (ADR 0032): migration 0009's media columns, step names and derivatives table. */

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

let count = 0;
async function addFileSet(values: { mime?: string; mediaKind?: 'image' | 'pdf' } = {}) {
  const n = (count += 1);
  const [work] = await t.db
    .insert(works)
    .values({ accessionNumber: `media-${n}`, profileVersion: '0' })
    .returning();
  if (!work) throw new Error('no work');
  const [fileSet] = await t.db
    .insert(fileSets)
    .values({ workId: work.id, role: 'A', rank: 1, accessionNumber: `media-${n}-1`, ...values })
    .returning();
  if (!fileSet) throw new Error('no file set');
  return fileSet;
}

/** Drizzle wraps driver errors; the Postgres message is on `cause`. */
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { cause?: { message?: string } }).cause?.message ?? error);
  }
  throw new Error('expected the query to fail');
}

describe('migration 0009', () => {
  it('backfills the media kind of file sets ingested before it from their media type', async () => {
    const before = await Promise.all(
      ['image/tiff', 'image/heic', 'video/mp4', 'audio/wav', 'application/pdf', 'text/plain'].map(
        (mime) => addFileSet({ mime }),
      ),
    );
    const unknown = await addFileSet();
    const recorded = await addFileSet({ mime: 'image/jpeg', mediaKind: 'pdf' });
    // The migration's last statement, as the migrator runs it.
    const backfill = readFileSync(join(MIGRATIONS_FOLDER, '0009_media.sql'), 'utf8')
      .split('--> statement-breakpoint')
      .at(-1);
    await t.client.exec(backfill ?? '');
    const kinds = await Promise.all(
      [...before, unknown, recorded].map(async ({ id }) => {
        const [row] = await t.db
          .select({ mediaKind: fileSets.mediaKind })
          .from(fileSets)
          .where(eq(fileSets.id, id));
        return row?.mediaKind;
      }),
    );
    expect(kinds).toEqual(['image', 'image', 'video', 'audio', 'pdf', 'other', null, 'pdf']);
  });

  it('checks media kinds, durations and page counts', async () => {
    const { id } = await addFileSet();
    const set = (assignment: ReturnType<typeof sql>) =>
      t.db.execute(sql`update file_sets set ${assignment} where id = ${id}`);
    expect(await failure(set(sql`media_kind = 'film'`))).toMatch(/file_sets_media_kind_check/);
    expect(await failure(set(sql`duration_ms = 0`))).toMatch(/file_sets_duration_ms_check/);
    expect(await failure(set(sql`page_count = 0`))).toMatch(/file_sets_page_count_check/);
    await set(sql`media_kind = 'video', duration_ms = 754320, media = '{"fps": 25}'`);
  });

  it('accepts the media steps', async () => {
    const { id } = await addFileSet();
    for (const step of ['probe', 'transcode', 'poster', 'pages', 'text'] as const) {
      await t.db.insert(fileSetSteps).values({ fileSetId: id, step });
    }
    expect(
      await failure(
        t.db.execute(sql`insert into file_set_steps (file_set_id, step) values (${id}, 'ocr')`),
      ),
    ).toMatch(/file_set_steps_step_check/);
  });
});

describe('derivatives', () => {
  it('upserts one row per file set, kind, seq and language, keeping its id', async () => {
    const { id: fileSetId } = await addFileSet({ mediaKind: 'pdf' });
    const page = await upsertDerivative(t.db, {
      fileSetId,
      kind: 'page',
      seq: 1,
      key: 'pyramids/p1.tif',
    });
    expect(page).toMatchObject({ seq: 1, language: null, status: 'pending', width: null });
    const again = await upsertDerivative(t.db, {
      fileSetId,
      kind: 'page',
      seq: 1,
      key: 'pyramids/p1.tif',
      width: 2550,
      height: 3300,
      status: 'complete',
    });
    expect(again).toMatchObject({ id: page.id, width: 2550, height: 3300, status: 'complete' });

    // A null language is one value (NULLS NOT DISTINCT): one stream, not one per write.
    const hls = await upsertDerivative(t.db, { fileSetId, kind: 'hls', key: 'media/a/index.m3u8' });
    const hlsAgain = await upsertDerivative(t.db, {
      fileSetId,
      kind: 'hls',
      key: 'media/a/index.m3u8',
    });
    expect(hlsAgain.id).toBe(hls.id);
    await upsertDerivative(t.db, { fileSetId, kind: 'captions', language: 'en', key: 'en.vtt' });
    await upsertDerivative(t.db, { fileSetId, kind: 'captions', language: 'es', key: 'es.vtt' });

    expect(
      (await listDerivatives(t.db, fileSetId)).map((d) => [d.kind, d.seq, d.language]),
    ).toEqual([
      ['captions', 0, 'en'],
      ['captions', 0, 'es'],
      ['hls', 0, null],
      ['page', 1, null],
    ]);
    expect((await listDerivatives(t.db, fileSetId, 'page')).map((d) => d.id)).toEqual([page.id]);
  });

  it('checks kinds, statuses and page numbers', async () => {
    const { id } = await addFileSet();
    const insert = (kind: string, status: string, seq: number) =>
      t.db.execute(sql`
        insert into file_set_derivatives (file_set_id, kind, status, seq, key)
        values (${id}, ${kind}, ${status}, ${seq}, 'k')
      `);
    expect(await failure(insert('thumbnail', 'pending', 0))).toMatch(
      /file_set_derivatives_kind_check/,
    );
    expect(await failure(insert('page', 'done', 1))).toMatch(/file_set_derivatives_status_check/);
    expect(await failure(insert('page', 'pending', -1))).toMatch(/file_set_derivatives_seq_check/);
  });

  it('go with their file set', async () => {
    const { id: fileSetId, workId } = await addFileSet({ mediaKind: 'pdf' });
    await upsertDerivative(t.db, { fileSetId, kind: 'page', seq: 1, key: 'k1' });
    await upsertDerivative(t.db, { fileSetId, kind: 'download', key: 'k2' });
    await t.db.delete(works).where(eq(works.id, workId));
    const result = await t.db.execute(
      sql`select count(*)::int as n from ${fileSetDerivatives} where file_set_id = ${fileSetId}`,
    );
    expect(rowsOf<{ n: number }>(result)[0]?.n).toBe(0);
  });
});

describe('PDF pages (S16d)', () => {
  const keyOf = (id: string) => `pyramids/${id}.tif`;

  it('mints UUIDv7 ids in time order', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });

  it('writes pending pages keyed by their ids; a second split keeps ids, keys and status', async () => {
    const { id: fileSetId } = await addFileSet({ mediaKind: 'pdf' });
    const input = Array.from({ length: 250 }, (_, i) => ({
      seq: i + 1,
      label: `p. ${i + 1}`,
      attributes: { textLayer: i % 2 === 0 },
    }));
    const first = await ensurePages(t.db, fileSetId, input, keyOf);
    expect(first).toHaveLength(250);
    expect(first.map((p) => p.seq)).toEqual(input.map((p) => p.seq));
    expect(first.every((p) => p.key === keyOf(p.id) && p.status === 'pending')).toBe(true);

    const done = first[0];
    if (done === undefined) throw new Error('no page');
    expect(
      await settlePage(t.db, done.id, {
        status: 'complete',
        width: 2550,
        height: 3300,
        size: 10,
        attributes: { levels: 5 },
      }),
    ).toBe(true);
    const again = await ensurePages(
      t.db,
      fileSetId,
      input.map((p) => ({ ...p, label: `Page ${p.seq}` })),
      keyOf,
    );
    expect(again.map((p) => [p.id, p.key])).toEqual(first.map((p) => [p.id, p.key]));
    expect(again[0]?.status).toBe('complete');
    const stored = await getDerivative(t.db, done.id);
    // Split's attributes are rewritten, the page step's kept.
    expect(stored).toMatchObject({
      label: 'Page 1',
      width: 2550,
      attributes: { textLayer: true, levels: 5 },
    });
  });

  it('reports progress, the first failed page before ones that never ran, and lists by page', async () => {
    const { id: fileSetId } = await addFileSet({ mediaKind: 'pdf' });
    const pages = await ensurePages(
      t.db,
      fileSetId,
      [1, 2, 3, 4].map((seq) => ({ seq, label: null, attributes: {} })),
      keyOf,
    );
    const [p1, p2, , p4] = pages;
    for (const page of [p1, p2]) {
      await settlePage(t.db, page?.id ?? '', {
        status: 'complete',
        width: 10,
        height: 10,
        size: 1,
        attributes: { levels: 1 },
      });
    }
    await settlePage(t.db, p4?.id ?? '', {
      status: 'failed',
      attributes: { error: { code: 'pdf-unreadable', message: 'bad page' } },
    });
    expect(await pageProgress(t.db, fileSetId)).toEqual({
      total: 4,
      complete: 2,
      firstUnfinished: {
        seq: 4,
        status: 'failed',
        attributes: { error: { code: 'pdf-unreadable', message: 'bad page' } },
      },
    });
    expect((await findDerivative(t.db, fileSetId, 'page', 2))?.id).toBe(p2?.id);
    expect((await listPages(t.db, fileSetId, { after: 1, limit: 2 })).map((p) => p.seq)).toEqual([
      2, 3,
    ]);
    expect(
      await settlePage(t.db, '01990000-0000-7000-8000-000000000999', {
        status: 'failed',
        attributes: {},
      }),
    ).toBe(false);
  });
});
