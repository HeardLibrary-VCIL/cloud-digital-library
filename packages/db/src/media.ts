import { and, asc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Executor } from './client.js';
import {
  fileSetDerivatives,
  fileSets,
  pageTexts,
  type DerivativeKind,
  type DerivativeStatus,
  type TextEngine,
} from './schema.js';

/**
 * The derivatives repository (S16, ADR 0032): the pages, streams, caption tracks and download
 * copies the media steps make of a file set. A step writes each one with `upsertDerivative`, so
 * a retried or re-run step leaves one row per (file set, kind, seq, language) and keeps its id,
 * which for a page is its IIIF image id. The rows go with their file set (ON DELETE CASCADE).
 */

export type FileSetDerivative = typeof fileSetDerivatives.$inferSelect;

export interface DerivativeInput {
  readonly fileSetId: string;
  readonly kind: DerivativeKind;
  /** Page number (from 1) of a page; 0 (the default) for the other kinds. */
  readonly seq?: number;
  /** Language of a caption track. */
  readonly language?: string | null;
  readonly key: string;
  readonly mime?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly durationMs?: number | null;
  readonly size?: number | null;
  readonly label?: string | null;
  readonly status?: DerivativeStatus;
  readonly attributes?: Record<string, unknown> | null;
}

/** Writes a derivative, or rewrites the one with the same file set, kind, seq and language. */
export async function upsertDerivative(
  db: Executor,
  input: DerivativeInput,
): Promise<FileSetDerivative> {
  const values = {
    key: input.key,
    mime: input.mime ?? null,
    width: input.width ?? null,
    height: input.height ?? null,
    durationMs: input.durationMs ?? null,
    size: input.size ?? null,
    label: input.label ?? null,
    status: input.status ?? 'pending',
    attributes: input.attributes ?? null,
  };
  const [row] = await db
    .insert(fileSetDerivatives)
    .values({
      fileSetId: input.fileSetId,
      kind: input.kind,
      seq: input.seq ?? 0,
      language: input.language ?? null,
      ...values,
    })
    .onConflictDoUpdate({
      target: [
        fileSetDerivatives.fileSetId,
        fileSetDerivatives.kind,
        fileSetDerivatives.seq,
        fileSetDerivatives.language,
      ],
      set: { ...values, updatedAt: sql`now()` },
    })
    .returning();
  if (row === undefined) throw new Error('upsert returned no row');
  return row;
}

/** A file set's derivatives (of one kind), by kind, seq and language. */
export async function listDerivatives(
  db: Executor,
  fileSetId: string,
  kind?: DerivativeKind,
): Promise<FileSetDerivative[]> {
  return db
    .select()
    .from(fileSetDerivatives)
    .where(
      and(
        eq(fileSetDerivatives.fileSetId, fileSetId),
        kind !== undefined ? eq(fileSetDerivatives.kind, kind) : undefined,
      ),
    )
    .orderBy(
      asc(fileSetDerivatives.kind),
      asc(fileSetDerivatives.seq),
      asc(fileSetDerivatives.language),
    );
}

/**
 * The finished streams, caption tracks and download copies of a work's file sets (what the
 * staff UI plays and offers), by file set, kind and language. Pages are listed per file set.
 */
export async function listWorkDeliveries(
  db: Executor,
  workId: string,
): Promise<FileSetDerivative[]> {
  const rows = await db
    .select({ derivative: fileSetDerivatives })
    .from(fileSetDerivatives)
    .innerJoin(fileSets, eq(fileSets.id, fileSetDerivatives.fileSetId))
    .where(
      and(
        eq(fileSets.workId, workId),
        inArray(fileSetDerivatives.kind, ['hls', 'captions', 'download']),
        eq(fileSetDerivatives.status, 'complete'),
      ),
    )
    .orderBy(
      asc(fileSetDerivatives.fileSetId),
      asc(fileSetDerivatives.kind),
      asc(fileSetDerivatives.language),
    );
  return rows.map((row) => row.derivative);
}

/**
 * A new UUIDv7 (RFC 9562), like the database's `uuid_generate_v7()`: a page's id is minted before
 * its row is written because its S3 key (`keyOf`) is derived from it.
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let ms = now;
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A page of a PDF as the split step found it. */
export interface PageInput {
  /** From 1. */
  readonly seq: number;
  readonly label: string | null;
  readonly attributes: Record<string, unknown>;
}

/** A page row: the id is the page's IIIF image id and `key` its pyramid. */
export interface PageRow {
  readonly id: string;
  readonly seq: number;
  readonly key: string;
  readonly status: DerivativeStatus;
}

/** Rows per insert: far below the Data API's request and response limits. */
const PAGE_CHUNK = 100;

/**
 * Writes the page rows of a PDF file set (S16d, ADR 0034), `pending` until the page step
 * renders them. A page that already has a row keeps its id, key and status (its label is
 * rewritten and the attributes merged), so a retried split never changes a page's IIIF id. `keyOf` gives a
 * new page's key from its id.
 */
export async function ensurePages(
  db: Executor,
  fileSetId: string,
  pages: readonly PageInput[],
  keyOf: (id: string) => string,
): Promise<PageRow[]> {
  const rows: PageRow[] = [];
  for (let at = 0; at < pages.length; at += PAGE_CHUNK) {
    const chunk = pages.slice(at, at + PAGE_CHUNK).map((page) => {
      const id = uuidv7();
      return {
        id,
        fileSetId,
        kind: 'page' as const,
        seq: page.seq,
        key: keyOf(id),
        mime: 'image/tiff',
        label: page.label,
        attributes: page.attributes,
      };
    });
    const written = await db
      .insert(fileSetDerivatives)
      .values(chunk)
      .onConflictDoUpdate({
        target: [
          fileSetDerivatives.fileSetId,
          fileSetDerivatives.kind,
          fileSetDerivatives.seq,
          fileSetDerivatives.language,
        ],
        set: {
          label: sql`excluded.label`,
          // What the page step recorded (its pyramid levels) stays.
          attributes: sql`coalesce(${fileSetDerivatives.attributes}, '{}'::jsonb) || excluded.attributes`,
          updatedAt: sql`now()`,
        },
      })
      .returning({
        id: fileSetDerivatives.id,
        seq: fileSetDerivatives.seq,
        key: fileSetDerivatives.key,
        status: fileSetDerivatives.status,
      });
    rows.push(...written);
  }
  return rows.sort((a, b) => a.seq - b.seq);
}

/** One derivative by id. */
export async function getDerivative(
  db: Executor,
  id: string,
): Promise<FileSetDerivative | undefined> {
  const [row] = await db.select().from(fileSetDerivatives).where(eq(fileSetDerivatives.id, id));
  return row;
}

/** A file set's derivative of `kind` at `seq` (and no language). */
export async function findDerivative(
  db: Executor,
  fileSetId: string,
  kind: DerivativeKind,
  seq = 0,
): Promise<FileSetDerivative | undefined> {
  const [row] = await db
    .select()
    .from(fileSetDerivatives)
    .where(
      and(
        eq(fileSetDerivatives.fileSetId, fileSetId),
        eq(fileSetDerivatives.kind, kind),
        eq(fileSetDerivatives.seq, seq),
        isNull(fileSetDerivatives.language),
      ),
    );
  return row;
}

/**
 * Settles a page: `complete` with its pyramid's size, or `failed`. Attributes are merged into
 * what split recorded. Returns false when the page row is gone (its file set was deleted).
 */
export async function settlePage(
  db: Executor,
  id: string,
  outcome:
    | {
        readonly status: 'complete';
        readonly width: number;
        readonly height: number;
        readonly size: number;
        readonly attributes: Record<string, unknown>;
      }
    | { readonly status: 'failed'; readonly attributes: Record<string, unknown> },
): Promise<boolean> {
  const updated = await db
    .update(fileSetDerivatives)
    .set({
      status: outcome.status,
      ...(outcome.status === 'complete'
        ? { width: outcome.width, height: outcome.height, size: outcome.size }
        : {}),
      attributes: sql`coalesce(${fileSetDerivatives.attributes}, '{}'::jsonb) || ${JSON.stringify(outcome.attributes)}::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(fileSetDerivatives.id, id), eq(fileSetDerivatives.kind, 'page')))
    .returning({ id: fileSetDerivatives.id });
  return updated.length > 0;
}

/** How far a PDF's pages got: counts, and the first page that is not complete. */
export interface PageProgress {
  readonly total: number;
  readonly complete: number;
  readonly firstUnfinished: {
    readonly seq: number;
    readonly status: DerivativeStatus;
    readonly attributes: Record<string, unknown> | null;
  } | null;
}

export async function pageProgress(db: Executor, fileSetId: string): Promise<PageProgress> {
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      complete: sql<number>`(count(*) filter (where ${fileSetDerivatives.status} = 'complete'))::int`,
    })
    .from(fileSetDerivatives)
    .where(and(eq(fileSetDerivatives.fileSetId, fileSetId), eq(fileSetDerivatives.kind, 'page')));
  const [unfinished] = await db
    .select({
      seq: fileSetDerivatives.seq,
      status: fileSetDerivatives.status,
      attributes: fileSetDerivatives.attributes,
    })
    .from(fileSetDerivatives)
    .where(
      and(
        eq(fileSetDerivatives.fileSetId, fileSetId),
        eq(fileSetDerivatives.kind, 'page'),
        ne(fileSetDerivatives.status, 'complete'),
      ),
    )
    // A failed page explains more than one that never ran.
    .orderBy(sql`${fileSetDerivatives.status} = 'failed' desc`, asc(fileSetDerivatives.seq))
    .limit(1);
  return {
    total: counts?.total ?? 0,
    complete: counts?.complete ?? 0,
    firstUnfinished: unfinished ?? null,
  };
}

/** Pages per request of `listPages`: well inside the Data API's 1 MiB responses. */
export const MAX_PAGE_LIST = 500;

/** A page as the staff UI lists it. */
export interface PageSummary {
  readonly id: string;
  readonly seq: number;
  readonly label: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly status: DerivativeStatus;
  /** Where the page's text came from (S16e); null while the page has none. */
  readonly textEngine: TextEngine | null;
}

/** A PDF file set's pages from `after` (a page number), in order. */
export async function listPages(
  db: Executor,
  fileSetId: string,
  options: { readonly after?: number; readonly limit?: number } = {},
): Promise<PageSummary[]> {
  return db
    .select({
      id: fileSetDerivatives.id,
      seq: fileSetDerivatives.seq,
      label: fileSetDerivatives.label,
      width: fileSetDerivatives.width,
      height: fileSetDerivatives.height,
      status: fileSetDerivatives.status,
      textEngine: pageTexts.engine,
    })
    .from(fileSetDerivatives)
    .leftJoin(pageTexts, eq(pageTexts.pageId, fileSetDerivatives.id))
    .where(
      and(
        eq(fileSetDerivatives.fileSetId, fileSetId),
        eq(fileSetDerivatives.kind, 'page'),
        gt(fileSetDerivatives.seq, options.after ?? 0),
      ),
    )
    .orderBy(asc(fileSetDerivatives.seq))
    .limit(Math.min(options.limit ?? MAX_PAGE_LIST, MAX_PAGE_LIST));
}

/** The accession number and label of a file set (names for its download copy), if it exists. */
export async function getFileSetNames(
  db: Executor,
  fileSetId: string,
): Promise<{ readonly accessionNumber: string; readonly label: string | null } | undefined> {
  const [row] = await db
    .select({ accessionNumber: fileSets.accessionNumber, label: fileSets.label })
    .from(fileSets)
    .where(eq(fileSets.id, fileSetId));
  return row;
}
