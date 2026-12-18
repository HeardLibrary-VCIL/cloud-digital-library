import { and, asc, count, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import type { Database, Executor } from './client.js';
import { NotFoundError } from './errors.js';
import { metadataExports, works, type ExportFormat, type ExportStatus } from './schema.js';
import { MAX_PAGE_SIZE, workFilterCondition, type Actor, type Page } from './works.js';

/**
 * The export repository (build plan §6.6 `POST /exports`, slice S9; ADR 0027). An export moves
 *
 *   queued → running → completed | failed
 *
 * The Admin API creates it and invokes the metadata-jobs function asynchronously with its id
 * and version; the function claims it (`claimExport`, which bumps the version, so a duplicate
 * delivery of the same invocation finds nothing to claim), reports progress under the claimed
 * version and completes or fails it. A job that stops reporting for longer than the function
 * can run is failed when the export is next read (`JOB_STALE_AFTER_SECONDS`).
 */

export type MetadataExport = typeof metadataExports.$inferSelect;

/** Which works an export contains; every given filter applies, none means every work. */
export interface ExportSelection {
  /** Keywords or an accession-number prefix, as the staff works list searches. */
  readonly q?: string;
  readonly collectionId?: string;
  readonly workIds?: readonly string[];
}

/**
 * A queued or running job whose last update is older than this is considered dead: the
 * metadata-jobs function runs for at most 15 minutes and its queued invocations expire after
 * 15 minutes (ADR 0027).
 */
export const JOB_STALE_AFTER_SECONDS = 16 * 60;

const ACTIVE: readonly ExportStatus[] = ['queued', 'running'];

export interface NewExport {
  readonly format: ExportFormat;
  readonly selection: ExportSelection;
}

export async function createExport(
  db: Database,
  input: NewExport,
  actor: Actor,
): Promise<MetadataExport> {
  const [created] = await db
    .insert(metadataExports)
    .values({
      format: input.format,
      selection: input.selection,
      createdBy: actor.username,
      updatedBy: actor.username,
    })
    .returning();
  if (!created) throw new Error('The export was not created');
  return created;
}

/** Fails every active export (or only `id`) that stopped reporting; see JOB_STALE_AFTER_SECONDS. */
async function expireStale(db: Executor, id?: string): Promise<void> {
  await db
    .update(metadataExports)
    .set({
      status: 'failed',
      error: 'the export job stopped without finishing; start a new export',
      finishedAt: sql`now()`,
      version: sql`${metadataExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        id !== undefined ? eq(metadataExports.id, id) : undefined,
        inArray(metadataExports.status, [...ACTIVE]),
        sql`${metadataExports.updatedAt} < now() - make_interval(secs => ${JOB_STALE_AFTER_SECONDS})`,
      ),
    );
}

export async function getExport(db: Executor, id: string): Promise<MetadataExport | undefined> {
  await expireStale(db, id);
  const [found] = await db
    .select()
    .from(metadataExports)
    .where(eq(metadataExports.id, id))
    .limit(1);
  return found;
}

/** Exports, newest first, keyset-paginated before id `before`. */
export async function listExports(
  db: Executor,
  options: { readonly before?: string | undefined; readonly limit: number },
): Promise<Page<MetadataExport>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  await expireStale(db);
  const rows = await db
    .select()
    .from(metadataExports)
    .where(options.before !== undefined ? lt(metadataExports.id, options.before) : undefined)
    .orderBy(desc(metadataExports.id))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/**
 * Starts the job of a queued export at `version`: returns it `running` at the next version, or
 * `undefined` when another invocation already claimed it (or it was failed meanwhile).
 */
export async function claimExport(
  db: Database,
  id: string,
  version: number,
): Promise<MetadataExport | undefined> {
  const [claimed] = await db
    .update(metadataExports)
    .set({
      status: 'running',
      startedAt: sql`now()`,
      version: sql`${metadataExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(metadataExports.id, id),
        eq(metadataExports.version, version),
        eq(metadataExports.status, 'queued'),
      ),
    )
    .returning();
  return claimed;
}

const running = (id: string, version: number) =>
  and(
    eq(metadataExports.id, id),
    eq(metadataExports.version, version),
    eq(metadataExports.status, 'running'),
  );

/**
 * Records progress of the running job (`version` as claimed); also its heartbeat. Returns false
 * when the export is no longer this job's (it was expired as stale), so the job can stop.
 */
export async function recordExportProgress(
  db: Database,
  id: string,
  version: number,
  progress: { readonly workCount: number; readonly processedCount: number },
): Promise<boolean> {
  const updated = await db
    .update(metadataExports)
    .set({ ...progress, updatedAt: sql`now()` })
    .where(running(id, version))
    .returning({ id: metadataExports.id });
  return updated.length > 0;
}

export async function completeExport(
  db: Database,
  id: string,
  version: number,
  result: {
    readonly resultKey: string;
    readonly resultSize: number;
    readonly workCount: number;
  },
): Promise<MetadataExport | undefined> {
  const [completed] = await db
    .update(metadataExports)
    .set({
      status: 'completed',
      resultKey: result.resultKey,
      resultSize: result.resultSize,
      workCount: result.workCount,
      processedCount: result.workCount,
      finishedAt: sql`now()`,
      version: sql`${metadataExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(running(id, version))
    .returning();
  return completed;
}

/** Fails an active export with a message for staff (`version`: the claimed one, if any). */
export async function failExport(
  db: Database,
  id: string,
  error: string,
  version?: number,
): Promise<MetadataExport | undefined> {
  const [failed] = await db
    .update(metadataExports)
    .set({
      status: 'failed',
      error,
      finishedAt: sql`now()`,
      version: sql`${metadataExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(metadataExports.id, id),
        inArray(metadataExports.status, [...ACTIVE]),
        version !== undefined ? eq(metadataExports.version, version) : undefined,
      ),
    )
    .returning();
  return failed;
}

export async function requireExport(db: Executor, id: string): Promise<MetadataExport> {
  const found = await getExport(db, id);
  if (!found) throw new NotFoundError('export', id);
  return found;
}

/** The number of works `selection` matches. */
export async function countExportWorks(db: Executor, selection: ExportSelection): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(works)
    .where(workFilterCondition(db, selection));
  return row?.n ?? 0;
}

/** What an export writes of a work. */
export interface ExportedWork {
  readonly id: string;
  readonly accessionNumber: string;
  readonly version: number;
  readonly mods: Record<string, unknown>;
}

/**
 * The works `selection` matches in id order, a page at a time. Pages are small because MODS
 * records travel whole and a Data API response is capped at 1 MiB.
 */
export async function* exportWorks(
  db: Executor,
  selection: ExportSelection,
  pageSize = 50,
): AsyncGenerator<ExportedWork[]> {
  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({
        id: works.id,
        accessionNumber: works.accessionNumber,
        version: works.version,
        mods: works.mods,
      })
      .from(works)
      .where(
        and(
          after !== undefined ? gt(works.id, after) : undefined,
          workFilterCondition(db, selection),
        ),
      )
      .orderBy(asc(works.id))
      .limit(pageSize);
    if (page.length > 0) yield page;
    const last = page.at(-1);
    if (last === undefined || page.length < pageSize) return;
    after = last.id;
  }
}
