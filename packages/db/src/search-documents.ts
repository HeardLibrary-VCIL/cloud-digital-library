import { sql } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';

/**
 * The analyzer version `rebuild_work_document` writes to `work_documents.search_version`
 * (migration 0021). A migration that changes how documents are built raises it in the function
 * and here; documents below it are rebuilt in chunks rather than in the migration. 1: the S1
 * analyzer (ADR 0051); 2: Facets v2 (places, types, keyed values; ADR 0054).
 */
export const SEARCH_DOCUMENT_VERSION = 2;

/**
 * Works per statement. A work takes about 0.5 ms to rebuild (45 s per 100k locally, the keyword
 * report of 2026-10-28), so a chunk is about a second: far inside the Data API's 45 s, and each
 * chunk commits on its own.
 */
export const REBUILD_CHUNK = 2000;

export interface RebuildProgress {
  /** Documents rebuilt by this call. */
  readonly rebuilt: number;
  /** Documents still below SEARCH_DOCUMENT_VERSION. */
  readonly remaining: number;
  /** Milliseconds spent. */
  readonly elapsedMs: number;
}

export interface RebuildOptions {
  /** Stop starting chunks after this many milliseconds (default: no limit). */
  readonly budgetMs?: number;
  readonly chunk?: number;
  /** Injectable for tests. */
  readonly now?: () => number;
  /** After each chunk: documents rebuilt so far and milliseconds spent. */
  readonly onChunk?: (rebuilt: number, elapsedMs: number) => void;
}

/**
 * Rebuilds the documents an older analyzer built, a chunk of works at a time in work id order
 * (keyset, so each chunk reads the primary key from where the last stopped), until none are left
 * or the budget is spent. Safe to run beside writes and twice at once: a work rebuilt twice is
 * rebuilt the same.
 */
export async function rebuildStaleDocuments(
  db: Executor,
  options: RebuildOptions = {},
): Promise<RebuildProgress> {
  const now = options.now ?? (() => Date.now());
  const chunk = options.chunk ?? REBUILD_CHUNK;
  const start = now();
  let after = '00000000-0000-0000-0000-000000000000';
  let rebuilt = 0;
  for (;;) {
    if (options.budgetMs !== undefined && now() - start >= options.budgetMs) break;
    const [row] = rowsOf<{ n: number | string; last: string | null }>(
      await db.execute(sql`
        with stale as (
          select d.work_id from work_documents as d
          where d.work_id > ${after}::uuid and d.search_version < ${SEARCH_DOCUMENT_VERSION}
          order by d.work_id
          limit ${chunk}
        ),
        done as (select s.work_id, rebuild_work_document(s.work_id) from stale as s)
        select count(*)::int as n, max(work_id::text) as last from done
      `),
    );
    const n = Number(row?.n ?? 0);
    rebuilt += n;
    if (n === 0 || row?.last === undefined || row.last === null) break;
    after = row.last;
    options.onChunk?.(rebuilt, now() - start);
  }
  const [left] = rowsOf<{ n: number | string }>(
    await db.execute(
      sql`select count(*)::int as n from work_documents where search_version < ${SEARCH_DOCUMENT_VERSION}`,
    ),
  );
  return { rebuilt, remaining: Number(left?.n ?? 0), elapsedMs: now() - start };
}
