import type { ModsRecord } from '@cdl/domain';
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import { InvalidStateError, NotFoundError } from './errors.js';
import type { IngestIssue } from './batches.js';
import { JOB_STALE_AFTER_SECONDS } from './exports.js';
import { appendOutboxEvents, type WorkChangedEvent } from './outbox.js';
import {
  metadataImportRows,
  metadataImports,
  works,
  workRevisions,
  type ImportRowStatus,
  type ImportStatus,
} from './schema.js';
import {
  derivedFromMods,
  MAX_PAGE_SIZE,
  rebuildWorkDocuments,
  revisionSnapshot,
  type Actor,
  type Page,
} from './works.js';

/**
 * The CSV metadata re-import repository (build plan §6.6 `POST /metadata-imports`, slice S9;
 * ADR 0027). An import moves
 *
 *   created → validating → invalid | applying → completed | completed_with_errors
 *                        ↘ failed (the job failed or stopped)
 *
 * Validation decides every row before anything changes: if any row is invalid, nothing is
 * applied. Applying writes the changed works in chunks, one transaction each, with the work
 * write rule of ADR 0020 (version guard, revision, document rebuild, outbox event); a work
 * changed by someone else after validation fails its row and keeps their edit. Every status
 * change bumps `version`, so of two deliveries of the same job only one gets past validation.
 */

export type MetadataImport = typeof metadataImports.$inferSelect;
export type MetadataImportRow = typeof metadataImportRows.$inferSelect;

const ACTIVE: readonly ImportStatus[] = ['validating', 'applying'];

/** Rows per insert statement; well below the Data API's request limits. */
const ROW_INSERT_CHUNK = 100;

const json = (value: unknown) => JSON.stringify(value);

export async function createImport(
  db: Database,
  input: { readonly label?: string | null },
  actor: Actor,
): Promise<MetadataImport> {
  const [created] = await db
    .insert(metadataImports)
    .values({ label: input.label ?? null, createdBy: actor.username, updatedBy: actor.username })
    .returning();
  if (!created) throw new Error('The import was not created');
  return created;
}

/** Fails active imports (or only `id`) that stopped reporting; see JOB_STALE_AFTER_SECONDS. */
async function expireStale(db: Executor, id?: string): Promise<void> {
  await db
    .update(metadataImports)
    .set({
      status: 'failed',
      issues: sql`${metadataImports.issues} || ${json([
        {
          code: 'job-failed',
          message:
            'the import job stopped without finishing; export again and import the new sheet',
        },
      ])}::jsonb`,
      finishedAt: sql`now()`,
      version: sql`${metadataImports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        id !== undefined ? eq(metadataImports.id, id) : undefined,
        inArray(metadataImports.status, [...ACTIVE]),
        sql`${metadataImports.updatedAt} < now() - make_interval(secs => ${JOB_STALE_AFTER_SECONDS})`,
      ),
    );
}

export async function getImport(db: Executor, id: string): Promise<MetadataImport | undefined> {
  await expireStale(db, id);
  const [found] = await db
    .select()
    .from(metadataImports)
    .where(eq(metadataImports.id, id))
    .limit(1);
  return found;
}

async function requireImport(db: Executor, id: string): Promise<MetadataImport> {
  const found = await getImport(db, id);
  if (!found) throw new NotFoundError('import', id);
  return found;
}

/** Imports, newest first, keyset-paginated before id `before`. */
export async function listImports(
  db: Executor,
  options: { readonly before?: string | undefined; readonly limit: number },
): Promise<Page<MetadataImport>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  await expireStale(db);
  const rows = await db
    .select()
    .from(metadataImports)
    .where(options.before !== undefined ? lt(metadataImports.id, options.before) : undefined)
    .orderBy(desc(metadataImports.id))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** An import's rows in sheet order, optionally of one status, keyset-paginated after `after`. */
export async function listImportRows(
  db: Executor,
  importId: string,
  options: {
    readonly after?: number | undefined;
    readonly status?: ImportRowStatus | undefined;
    readonly limit: number;
  },
): Promise<Page<MetadataImportRow>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  await requireImport(db, importId);
  const rows = await db
    .select()
    .from(metadataImportRows)
    .where(
      and(
        eq(metadataImportRows.importId, importId),
        options.status !== undefined ? eq(metadataImportRows.status, options.status) : undefined,
        options.after !== undefined ? gt(metadataImportRows.rowNumber, options.after) : undefined,
      ),
    )
    .orderBy(asc(metadataImportRows.rowNumber))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/**
 * Starts the job of a created import: `validating` at the next version (the job's run), started
 * by `actor`, whose name the work writes will carry. Only once: a finished or failed import is
 * not started again (export again and create a new import).
 */
export async function startImport(db: Database, id: string, actor: Actor): Promise<MetadataImport> {
  const [started] = await db
    .update(metadataImports)
    .set({
      status: 'validating',
      startedAt: sql`now()`,
      startedBy: actor.username,
      updatedBy: actor.username,
      version: sql`${metadataImports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(metadataImports.id, id), eq(metadataImports.status, 'created')))
    .returning();
  if (started) return started;
  const current = await requireImport(db, id);
  throw new InvalidStateError('import', id, current.status, 'cannot be started again');
}

/** A row as validation decided it. */
export interface ValidatedImportRow {
  readonly row: number;
  readonly status: Extract<ImportRowStatus, 'valid' | 'unchanged' | 'invalid'>;
  readonly workId: string | null;
  readonly accessionNumber: string | null;
  readonly expectedVersion: number | null;
  readonly errors: readonly IngestIssue[];
}

/**
 * Records the validation of the run at `version`: `invalid` (some sheet issue or row error;
 * nothing will change) or `applying`, with every row. Returns the import at its new version, or
 * `undefined` when the run was superseded (another delivery got here first, or it was expired).
 */
export async function recordImportValidation(
  db: Database,
  id: string,
  version: number,
  outcome: {
    readonly issues: readonly IngestIssue[];
    readonly rows: readonly ValidatedImportRow[];
  },
): Promise<MetadataImport | undefined> {
  const errorCount = outcome.rows.filter((r) => r.status === 'invalid').length;
  const unchangedCount = outcome.rows.filter((r) => r.status === 'unchanged').length;
  const invalid = outcome.issues.length > 0 || errorCount > 0;
  return db.transaction(async (tx) => {
    const [recorded] = await tx
      .update(metadataImports)
      .set({
        status: invalid ? 'invalid' : 'applying',
        issues: [...outcome.issues],
        rowCount: outcome.rows.length,
        unchangedCount,
        errorCount,
        updatedCount: 0,
        ...(invalid ? { finishedAt: sql`now()` } : {}),
        version: sql`${metadataImports.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(metadataImports.id, id),
          eq(metadataImports.version, version),
          eq(metadataImports.status, 'validating'),
        ),
      )
      .returning();
    if (!recorded) return undefined;
    for (let start = 0; start < outcome.rows.length; start += ROW_INSERT_CHUNK) {
      await tx.insert(metadataImportRows).values(
        outcome.rows.slice(start, start + ROW_INSERT_CHUNK).map((row) => ({
          importId: id,
          rowNumber: row.row,
          status: row.status,
          workId: row.workId,
          accessionNumber: row.accessionNumber,
          expectedVersion: row.expectedVersion,
          errors: [...row.errors],
        })),
      );
    }
    return recorded;
  });
}

/** One work to update: the row, the work at the version the sheet was exported at, its record. */
export interface ImportChange {
  readonly row: number;
  readonly workId: string;
  readonly expectedVersion: number;
  readonly mods: ModsRecord;
}

/**
 * Applies a chunk of changes in one transaction, while the import is `applying` at `version`:
 * every work still at its expected version gets the new record, a revision, its document
 * rebuilt and a `work.changed updated` event; the others (changed or deleted since validation)
 * fail their row with `version-stale`. Returns undefined, changing nothing, when the import is
 * no longer this run's.
 */
export async function applyImportChunk(
  db: Database,
  id: string,
  version: number,
  changes: readonly ImportChange[],
  actor: Actor,
): Promise<{ readonly updated: number; readonly failed: number } | undefined> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: metadataImports.id })
      .from(metadataImports)
      .where(
        and(
          eq(metadataImports.id, id),
          eq(metadataImports.version, version),
          eq(metadataImports.status, 'applying'),
        ),
      )
      .for('update');
    if (!current) return undefined;

    const values = changes.map((change) => {
      const derived = derivedFromMods(change.mods);
      return {
        id: change.workId,
        version: change.expectedVersion,
        mods: derived.mods,
        profileVersion: derived.profileVersion,
        yearStart: derived.yearStart,
        yearEnd: derived.yearEnd,
      };
    });
    const updatedIds =
      values.length === 0
        ? []
        : rowsOf<{ id: string }>(
            await tx.execute(sql`
              update works as w
              set mods = c.mods, profile_version = c."profileVersion",
                  year_start = c."yearStart", year_end = c."yearEnd",
                  version = w.version + 1, updated_at = now(), updated_by = ${actor.username}
              from jsonb_to_recordset(${json(values)}::jsonb) as c(
                id uuid, version int, mods jsonb, "profileVersion" text,
                "yearStart" int, "yearEnd" int)
              where w.id = c.id and w.version = c.version
              returning w.id`),
          ).map((row) => row.id);

    const updated =
      updatedIds.length === 0
        ? []
        : await tx
            .select()
            .from(works)
            .where(
              sql`${works.id} in (select jsonb_array_elements_text(${json(updatedIds)}::jsonb)::uuid)`,
            );
    if (updated.length > 0) {
      await tx.insert(workRevisions).values(
        updated.map((work) => ({
          workId: work.id,
          version: work.version,
          snapshot: revisionSnapshot(work),
          createdBy: actor.username,
        })),
      );
      await rebuildWorkDocuments(
        tx,
        updated.map((work) => work.id),
      );
      await appendOutboxEvents(
        tx,
        updated.map((work): WorkChangedEvent => ({
          eventType: 'work.changed',
          id: work.id,
          version: work.version,
          change: 'updated',
          actor: actor.username,
          fields: ['mods'],
        })),
      );
    }

    const versionOf = new Map(updated.map((work) => [work.id, work.version]));
    const outcomes = changes.map((change) => {
      const newVersion = versionOf.get(change.workId);
      return newVersion !== undefined
        ? { row: change.row, status: 'updated', newVersion, errors: [] }
        : {
            row: change.row,
            status: 'failed',
            newVersion: null,
            errors: [
              {
                code: 'version-stale',
                message:
                  'the work was changed or deleted while the import ran; its edit was kept, ' +
                  'export it again to edit it',
                row: change.row,
                column: 'version',
              },
            ],
          };
    });
    if (outcomes.length > 0) {
      await tx.execute(sql`
        update metadata_import_rows as r
        set status = o.status, new_version = o."newVersion", errors = o.errors, updated_at = now()
        from jsonb_to_recordset(${json(outcomes)}::jsonb)
          as o("row" int, status text, "newVersion" int, errors jsonb)
        where r.import_id = ${id}::uuid and r.row_number = o."row"`);
    }
    const failed = outcomes.length - updated.length;
    await tx
      .update(metadataImports)
      .set({
        updatedCount: sql`${metadataImports.updatedCount} + ${updated.length}`,
        errorCount: sql`${metadataImports.errorCount} + ${failed}`,
        updatedAt: sql`now()`,
      })
      .where(eq(metadataImports.id, id));
    return { updated: updated.length, failed };
  });
}

/** Ends an applying import: `completed`, or `completed_with_errors` when some row failed. */
export async function finishImport(
  db: Database,
  id: string,
  version: number,
): Promise<MetadataImport | undefined> {
  const [finished] = await db
    .update(metadataImports)
    .set({
      status: sql`case when ${metadataImports.errorCount} > 0 then 'completed_with_errors' else 'completed' end`,
      finishedAt: sql`now()`,
      version: sql`${metadataImports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(metadataImports.id, id),
        eq(metadataImports.version, version),
        eq(metadataImports.status, 'applying'),
      ),
    )
    .returning();
  return finished;
}

/**
 * Fails an active import with a `job-failed` issue (`version`: the run's, if known). Works
 * already written keep their new versions and revisions; their rows say `updated`.
 */
export async function failImport(
  db: Database,
  id: string,
  message: string,
  version?: number,
): Promise<MetadataImport | undefined> {
  const [failed] = await db
    .update(metadataImports)
    .set({
      status: 'failed',
      issues: sql`${metadataImports.issues} || ${json([{ code: 'job-failed', message }])}::jsonb`,
      finishedAt: sql`now()`,
      version: sql`${metadataImports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(metadataImports.id, id),
        inArray(metadataImports.status, [...ACTIVE]),
        version !== undefined ? eq(metadataImports.version, version) : undefined,
      ),
    )
    .returning();
  return failed;
}

/** The current state of the given works (for validating a sheet against them). */
export async function loadWorksForImport(
  db: Executor,
  ids: readonly string[],
): Promise<
  Map<
    string,
    { id: string; accessionNumber: string; version: number; mods: Record<string, unknown> }
  >
> {
  const found = new Map<
    string,
    { id: string; accessionNumber: string; version: number; mods: Record<string, unknown> }
  >();
  // Pages small enough for the Data API's 1 MiB responses (MODS records travel whole).
  const PAGE = 50;
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += PAGE) {
    const page = await db
      .select({
        id: works.id,
        accessionNumber: works.accessionNumber,
        version: works.version,
        mods: works.mods,
      })
      .from(works)
      .where(
        sql`${works.id} in (select jsonb_array_elements_text(${json(unique.slice(start, start + PAGE))}::jsonb)::uuid)`,
      );
    for (const work of page) found.set(work.id, work);
  }
  return found;
}

/**
 * The records of the given works as they were at the given versions (their revisions): what an
 * export of that version contained. Keys are `<work id>@<version>`.
 */
export async function loadRevisionRecords(
  db: Executor,
  pairs: readonly { readonly workId: string; readonly version: number }[],
): Promise<Map<string, Record<string, unknown>>> {
  const found = new Map<string, Record<string, unknown>>();
  const PAGE = 50;
  for (let start = 0; start < pairs.length; start += PAGE) {
    const page = pairs.slice(start, start + PAGE);
    const rows = await db
      .select({
        workId: workRevisions.workId,
        version: workRevisions.version,
        snapshot: workRevisions.snapshot,
      })
      .from(workRevisions)
      .where(
        sql`(${workRevisions.workId}, ${workRevisions.version}) in (
          select p."workId", p.version
          from jsonb_to_recordset(${json(page)}::jsonb) as p("workId" uuid, version int))`,
      );
    for (const row of rows) {
      const mods = row.snapshot['mods'];
      if (typeof mods === 'object' && mods !== null) {
        found.set(`${row.workId}@${String(row.version)}`, mods as Record<string, unknown>);
      }
    }
  }
  return found;
}
