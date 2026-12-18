import { and, eq, sql } from 'drizzle-orm';
import type { Database, Executor } from './client.js';
import { NotFoundError } from './errors.js';
import { settlePage } from './media.js';
import { fileSetDerivatives, fileSets, pageTexts, type TextEngine } from './schema.js';

/**
 * The page-text repository (S16e, ADR 0036): what the page step read off a PDF page, written in
 * the same transaction that completes the page, and what the staff UI (and later page-text
 * search, S14c) reads back one page at a time.
 */

/**
 * A word of a page: its box in canvas pixels (`x`, `y` of the top left corner, width, height),
 * the word, and the engine's confidence in it (0-100; 100 for a text layer).
 */
export type PageWord = readonly [
  x: number,
  y: number,
  w: number,
  h: number,
  word: string,
  confidence: number,
];

export type PageText = typeof pageTexts.$inferSelect;

/** The text of one page, as the page step found it. */
export interface PageTextInput {
  readonly engine: TextEngine;
  readonly text: string;
  readonly words: readonly PageWord[];
  /** Mean word confidence of OCR; null for a text layer. */
  readonly confidence: number | null;
  /** Where the raw engine response was kept, if it was. */
  readonly rawKey: string | null;
}

/**
 * At most this many words are kept per page: a dense newspaper page has about 10,000, and the
 * row must stay well inside the Data API's 1 MiB responses when it is read back.
 */
export const MAX_PAGE_WORDS = 20_000;

/** Writes a page's text, or rewrites it (a page rendered again). */
export async function upsertPageText(
  db: Executor,
  page: { readonly pageId: string; readonly fileSetId: string; readonly seq: number },
  input: PageTextInput,
): Promise<void> {
  const values = {
    engine: input.engine,
    text: input.text,
    words: input.words.slice(0, MAX_PAGE_WORDS),
    confidence: input.confidence,
    rawKey: input.rawKey,
  };
  await db
    .insert(pageTexts)
    .values({ pageId: page.pageId, fileSetId: page.fileSetId, page: page.seq, ...values })
    .onConflictDoUpdate({ target: pageTexts.pageId, set: { ...values, updatedAt: sql`now()` } });
}

/**
 * Completes a page and records its text (or none) in one transaction, so a page is never
 * complete with half its facts. Returns false when the page row is gone (its file set was
 * deleted meanwhile).
 */
export async function completePage(
  db: Database,
  page: { readonly pageId: string; readonly fileSetId: string; readonly seq: number },
  outcome: {
    readonly width: number;
    readonly height: number;
    readonly size: number;
    readonly attributes: Record<string, unknown>;
  },
  text: PageTextInput | null,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const settled = await settlePage(tx, page.pageId, { status: 'complete', ...outcome });
    if (settled && text !== null) await upsertPageText(tx, page, text);
    return settled;
  });
}

/** One page's text, by file set and page number. */
export async function getPageText(
  db: Executor,
  fileSetId: string,
  seq: number,
): Promise<PageText | undefined> {
  const [row] = await db
    .select()
    .from(pageTexts)
    .where(and(eq(pageTexts.fileSetId, fileSetId), eq(pageTexts.page, seq)));
  return row;
}

/** A page's text with the page it belongs to, as the staff UI shows it. */
export interface WorkPageText extends PageText {
  /** The page image's id and size: the canvas the word boxes are in. */
  readonly label: string | null;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * The text of page `seq` of one PDF file set of a work: a file set that is not the work's is
 * missing (`NotFoundError`); a page without text gives undefined.
 */
export async function getWorkPageText(
  db: Executor,
  workId: string,
  fileSetId: string,
  seq: number,
): Promise<WorkPageText | undefined> {
  const found = await db
    .select({ id: fileSets.id })
    .from(fileSets)
    .where(and(eq(fileSets.id, fileSetId), eq(fileSets.workId, workId)));
  if (found.length === 0) throw new NotFoundError('file set', fileSetId);
  const [row] = await db
    .select({
      text: pageTexts,
      label: fileSetDerivatives.label,
      width: fileSetDerivatives.width,
      height: fileSetDerivatives.height,
    })
    .from(pageTexts)
    .innerJoin(fileSetDerivatives, eq(fileSetDerivatives.id, pageTexts.pageId))
    .where(and(eq(pageTexts.fileSetId, fileSetId), eq(pageTexts.page, seq)));
  return row === undefined
    ? undefined
    : { ...row.text, label: row.label, width: row.width, height: row.height };
}

/** How a PDF's pages got their text: pages per engine, pages without text, and words. */
export interface PageTextSummary {
  readonly pages: number;
  readonly textLayer: number;
  readonly ocr: number;
  readonly none: number;
  readonly words: number;
}

export async function pageTextSummary(db: Executor, fileSetId: string): Promise<PageTextSummary> {
  const [counts] = await db
    .select({
      pages: sql<number>`count(*)::int`,
      textLayer: sql<number>`(count(*) filter (where ${pageTexts.engine} = 'pdf:text-layer'))::int`,
      ocr: sql<number>`(count(*) filter (where ${pageTexts.engine} = 'textract:DetectDocumentText'))::int`,
      words: sql<number>`coalesce(sum(jsonb_array_length(${pageTexts.words})), 0)::int`,
    })
    .from(fileSetDerivatives)
    .leftJoin(pageTexts, eq(pageTexts.pageId, fileSetDerivatives.id))
    .where(and(eq(fileSetDerivatives.fileSetId, fileSetId), eq(fileSetDerivatives.kind, 'page')));
  const pages = counts?.pages ?? 0;
  const textLayer = counts?.textLayer ?? 0;
  const ocr = counts?.ocr ?? 0;
  return { pages, textLayer, ocr, none: pages - textLayer - ocr, words: counts?.words ?? 0 };
}
