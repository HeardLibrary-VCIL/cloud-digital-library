import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  completePage,
  ensurePages,
  fileSetDerivatives,
  fileSets,
  getPageText,
  getWorkPageText,
  listPages,
  MAX_PAGE_WORDS,
  NotFoundError,
  pageTexts,
  pageTextSummary,
  upsertPageText,
  works,
  type PageTextInput,
  type PageWord,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/** S16e (ADR 0036): migration 0010's page texts, written with their page and read back. */

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

let count = 0;
async function addPdf(pages = 3) {
  const n = (count += 1);
  const [work] = await t.db
    .insert(works)
    .values({ accessionNumber: `text-${n}`, profileVersion: '0' })
    .returning();
  if (!work) throw new Error('no work');
  const [fileSet] = await t.db
    .insert(fileSets)
    .values({ workId: work.id, role: 'A', rank: 1, accessionNumber: `text-${n}-1` })
    .returning();
  if (!fileSet) throw new Error('no file set');
  const rows = await ensurePages(
    t.db,
    fileSet.id,
    Array.from({ length: pages }, (_, i) => ({ seq: i + 1, label: null, attributes: {} })),
    (id) => `pyramids/${id}.tif`,
  );
  return { workId: work.id, fileSetId: fileSet.id, pages: rows };
}

const layer: PageTextInput = {
  engine: 'pdf:text-layer',
  text: 'The Colorado\nChautauqua',
  words: [
    [150, 270, 60, 30, 'The', 100],
    [215, 270, 160, 30, 'Colorado', 100],
    [150, 310, 200, 30, 'Chautauqua', 100],
  ],
  confidence: null,
  rawKey: null,
};
const done = { width: 2550, height: 3300, size: 1234, attributes: { levels: 5 } };

/** Drizzle wraps driver errors; the Postgres message is on `cause`. */
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { cause?: { message?: string } }).cause?.message ?? error);
  }
  throw new Error('expected the query to fail');
}

describe('page texts', () => {
  it('completes a page and records its text in one transaction', async () => {
    const { workId, fileSetId, pages } = await addPdf();
    const [first, second] = pages;
    if (first === undefined || second === undefined) throw new Error('no pages');
    expect(await completePage(t.db, { ...ids(first), fileSetId }, done, layer)).toBe(true);
    // A page without text (Textract could not read it) is complete without a row.
    expect(await completePage(t.db, { ...ids(second), fileSetId }, done, null)).toBe(true);

    const text = await getWorkPageText(t.db, workId, fileSetId, 1);
    expect(text).toMatchObject({
      pageId: first.id,
      page: 1,
      engine: 'pdf:text-layer',
      text: 'The Colorado\nChautauqua',
      words: layer.words,
      width: 2550,
      height: 3300,
    });
    expect(await getWorkPageText(t.db, workId, fileSetId, 2)).toBeUndefined();
    const listed = await listPages(t.db, fileSetId);
    expect(listed.map((p) => [p.seq, p.status, p.textEngine])).toEqual([
      [1, 'complete', 'pdf:text-layer'],
      [2, 'complete', null],
      [3, 'pending', null],
    ]);
    expect(await pageTextSummary(t.db, fileSetId)).toEqual({
      pages: 3,
      textLayer: 1,
      ocr: 0,
      none: 2,
      words: 3,
    });
  });

  it('rewrites the text of a page rendered again, keeping one row', async () => {
    const { fileSetId, pages } = await addPdf(1);
    const [page] = pages;
    if (page === undefined) throw new Error('no page');
    await upsertPageText(t.db, { ...ids(page), fileSetId }, layer);
    await upsertPageText(
      t.db,
      { ...ids(page), fileSetId },
      {
        engine: 'textract:DetectDocumentText',
        text: 'Chautauqua',
        words: [[150, 310, 200, 30, 'Chautauqua', 99.5]],
        confidence: 99.5,
        rawKey: 'text/p0001.json',
      },
    );
    const rows = await t.db.select().from(pageTexts).where(eq(pageTexts.fileSetId, fileSetId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ engine: 'textract:DetectDocumentText', confidence: 99.5 });
    expect(await pageTextSummary(t.db, fileSetId)).toMatchObject({ ocr: 1, none: 0 });
  });

  it('keeps at most MAX_PAGE_WORDS words of a page', async () => {
    const { fileSetId, pages } = await addPdf(1);
    const [page] = pages;
    if (page === undefined) throw new Error('no page');
    const words: PageWord[] = Array.from({ length: MAX_PAGE_WORDS + 5 }, (_, i) => [
      i % 2000,
      Math.floor(i / 2000),
      1,
      1,
      'w',
      90,
    ]);
    await upsertPageText(t.db, { ...ids(page), fileSetId }, { ...layer, words });
    expect((await getPageText(t.db, fileSetId, 1))?.words).toHaveLength(MAX_PAGE_WORDS);
  });

  it('checks engines and goes with its page and file set', async () => {
    const { fileSetId, pages } = await addPdf(2);
    const [first, second] = pages;
    if (first === undefined || second === undefined) throw new Error('no pages');
    expect(
      await failure(
        t.db.execute(
          sql`insert into page_texts (page_id, file_set_id, page, engine, text, words) values (${first.id}, ${fileSetId}, 1, 'tesseract', '', '[]')`,
        ),
      ),
    ).toMatch(/page_texts_engine_check/);
    await upsertPageText(t.db, { ...ids(first), fileSetId }, layer);
    await upsertPageText(t.db, { ...ids(second), fileSetId }, layer);
    await t.db.delete(fileSetDerivatives).where(eq(fileSetDerivatives.id, first.id));
    expect(await getPageText(t.db, fileSetId, 1)).toBeUndefined();
    await t.db.delete(fileSets).where(eq(fileSets.id, fileSetId));
    expect(await getPageText(t.db, fileSetId, 2)).toBeUndefined();
  });

  it("refuses another work's file set", async () => {
    const { fileSetId } = await addPdf(1);
    const other = await addPdf(1);
    await expect(getWorkPageText(t.db, other.workId, fileSetId, 1)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('records nothing for a page that is gone', async () => {
    const { fileSetId, pages } = await addPdf(1);
    const [page] = pages;
    if (page === undefined) throw new Error('no page');
    await t.db.delete(fileSetDerivatives).where(eq(fileSetDerivatives.id, page.id));
    expect(await completePage(t.db, { ...ids(page), fileSetId }, done, layer)).toBe(false);
    expect(await getPageText(t.db, fileSetId, 1)).toBeUndefined();
  });
});

function ids(page: { readonly id: string; readonly seq: number }) {
  return { pageId: page.id, seq: page.seq };
}
