import { and, asc, count, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import {
  ConflictError,
  FOREIGN_KEY_VIOLATION,
  InvalidReferenceError,
  InvalidStateError,
  NotFoundError,
  PreconditionFailedError,
  postgresErrorOf,
} from './errors.js';
import {
  ingestBatches,
  ingestRows,
  ROW_STATUSES,
  type BatchStatus,
  type FileSetRole,
  type RowStatus,
  type Visibility,
  type WorkBehavior,
  type WorkType,
} from './schema.js';
import { MAX_PAGE_SIZE, type Actor, type Page } from './works.js';

/**
 * The ingest batch repository (build plan §6.5, §6.6; ADR 0023). A batch moves through
 *
 *   created ⇄ validating → valid | invalid → (validate again) … → approved → (S5b) running → …
 *
 * Every change bumps `version`. A validation run is identified by the version that
 * `startValidation` gave the batch: `completeValidation` applies its results only while the
 * batch is still `validating` at that version, so a superseded or abandoned run (new uploads,
 * a re-validation after a crash) can never overwrite newer state. Validation never creates
 * works or file sets; that is the processing workflow's job after approval (S5b).
 */

export type IngestBatch = typeof ingestBatches.$inferSelect;
export type IngestRow = typeof ingestRows.$inferSelect;

/**
 * A validation problem. `code` is stable (clients branch on it); `row` is the spreadsheet row
 * (header = 1), `column` the header, `repeat` the 1-based position in a repeated column.
 */
export interface IngestIssue {
  readonly code: string;
  readonly message: string;
  readonly row?: number;
  readonly column?: string;
  readonly repeat?: number;
}

/** The work a sheet row describes, as it will be created (on the work's first row only). */
export interface IngestWork {
  readonly workType: WorkType;
  readonly visibility: Visibility;
  readonly behavior: WorkBehavior | null;
  readonly mods: Record<string, unknown>;
}

/** The uploaded object a row refers to, as the validator found it. */
export interface IngestFile {
  /** Key in the ingest bucket. */
  readonly key: string;
  readonly size: number;
  /** S3 ETag at validation time; processing copies only this version (If-Match). */
  readonly etag: string;
  /** Sniffed media type. */
  readonly mime: string;
}

/**
 * The caption track a video or audio row names (`captions`, S16b): an uploaded WebVTT file of
 * the batch and its language (`captions_language`, `en` when empty).
 */
export interface IngestCaptions extends Omit<IngestFile, 'mime'> {
  /** BCP 47 language tag. */
  readonly language: string;
}

/** What `ingest_rows.data` holds: the row as typed plus what validation derived from it. */
export interface IngestRowData {
  /** Every non-empty cell, header -> value as typed. */
  readonly cells: Readonly<Record<string, string>>;
  readonly workAccessionNumber?: string;
  readonly fileAccessionNumber?: string;
  readonly filename?: string;
  readonly role?: FileSetRole;
  readonly label?: string;
  /** The row that describes this row's work (its first row in the sheet). */
  readonly workRow?: number;
  /** Set on the describing row when its work columns are valid. */
  readonly work?: IngestWork;
  readonly file?: IngestFile;
  /** Set on access rows of video and audio works that name a caption file. */
  readonly captions?: IngestCaptions;
  /**
   * What validation noticed but does not refuse (ADR 0056): a `|` that split an abstract or a
   * note. Absent when there is nothing to say.
   */
  readonly warnings?: readonly IngestIssue[];
}

export interface ValidatedRow {
  readonly row: number;
  readonly status: Extract<RowStatus, 'valid' | 'invalid'>;
  readonly data: IngestRowData;
  readonly errors: readonly IngestIssue[];
}

export interface ValidationOutcome {
  /** Problems with the sheet as a whole; any of them makes the batch invalid. */
  readonly issues: readonly IngestIssue[];
  readonly rows: readonly ValidatedRow[];
  /** Key of the sheet that was validated, when it was found. */
  readonly sheetKey: string | null;
}

/** Statuses from which a batch may be validated (again). */
const VALIDATABLE: readonly BatchStatus[] = ['created', 'invalid', 'valid'];
/** Statuses in which uploads may still change the batch. */
const OPEN: readonly BatchStatus[] = ['created', 'validating', 'invalid', 'valid'];
/** Statuses reached by approval; approving again changes nothing. */
const APPROVED: readonly BatchStatus[] = [
  'approved',
  'running',
  'completed',
  'completed_with_errors',
  'failed',
];
/** Batches whose rows are about to become works (S5b) and so reserve their accession numbers. */
const RESERVING: readonly BatchStatus[] = ['approved', 'running'];

/**
 * A `validating` batch whose run started longer ago than this is treated as abandoned (the
 * validator crashed or timed out) and may be validated again. Longer than the validator's
 * 5-minute timeout.
 */
export const VALIDATION_STALE_AFTER_SECONDS = 360;

/** Rows per insert statement; keeps each Data API request well below its size limits. */
const ROW_INSERT_CHUNK = 100;

export interface NewBatch {
  readonly label?: string | null;
  /** The client's `Idempotency-Key`: a retried create returns the batch it made first. */
  readonly idempotencyKey?: string | null;
}

export async function getBatch(db: Executor, id: string): Promise<IngestBatch | undefined> {
  const [batch] = await db.select().from(ingestBatches).where(eq(ingestBatches.id, id)).limit(1);
  return batch;
}

async function requireBatch(db: Executor, id: string): Promise<IngestBatch> {
  const batch = await getBatch(db, id);
  if (!batch) throw new NotFoundError('batch', id);
  return batch;
}

/**
 * Creates a batch. With an idempotency key already used by the same user for the same label,
 * returns that batch with `created: false`; a key reused by someone else or for a different
 * label is a conflict.
 */
export async function createBatch(
  db: Database,
  input: NewBatch,
  actor: Actor,
): Promise<{ readonly batch: IngestBatch; readonly created: boolean }> {
  const label = input.label ?? null;
  const key = input.idempotencyKey ?? null;
  const [batch] = await db
    .insert(ingestBatches)
    .values({ label, idempotencyKey: key, createdBy: actor.username, updatedBy: actor.username })
    .onConflictDoNothing({ target: ingestBatches.idempotencyKey })
    .returning();
  if (batch) return { batch, created: true };
  const [existing] = key
    ? await db.select().from(ingestBatches).where(eq(ingestBatches.idempotencyKey, key)).limit(1)
    : [];
  if (existing?.createdBy !== actor.username || existing.label !== label) {
    throw new ConflictError(
      'ingest_batches_idempotency_key_unique',
      'This Idempotency-Key was already used for a different request',
    );
  }
  return { batch: existing, created: false };
}

/** Batches, newest first, keyset-paginated before id `before`. */
export async function listBatches(
  db: Executor,
  options: { readonly before?: string | undefined; readonly limit: number },
): Promise<Page<IngestBatch>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  const rows = await db
    .select()
    .from(ingestBatches)
    .where(options.before !== undefined ? lt(ingestBatches.id, options.before) : undefined)
    .orderBy(desc(ingestBatches.id))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** A batch's rows in sheet order, optionally of one status, keyset-paginated after `after`. */
export async function listBatchRows(
  db: Executor,
  batchId: string,
  options: {
    readonly after?: number | undefined;
    readonly status?: RowStatus | undefined;
    readonly limit: number;
  },
): Promise<Page<IngestRow>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  await requireBatch(db, batchId);
  const rows = await db
    .select()
    .from(ingestRows)
    .where(
      and(
        eq(ingestRows.batchId, batchId),
        options.status !== undefined ? eq(ingestRows.status, options.status) : undefined,
        options.after !== undefined ? gt(ingestRows.rowNumber, options.after) : undefined,
      ),
    )
    .orderBy(asc(ingestRows.rowNumber))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

function bump(actor: Actor) {
  return {
    version: sql`${ingestBatches.version} + 1`,
    updatedAt: sql`now()`,
    updatedBy: actor.username,
  };
}

function stateError(batch: IngestBatch, action: string): InvalidStateError {
  return new InvalidStateError('batch', batch.id, batch.status, `cannot ${action}`);
}

/**
 * Called before upload URLs are issued: new or replaced files invalidate any validation, so a
 * `valid` or `validating` batch returns to `created` (which also discards a running validation).
 * Refused once the batch is approved.
 */
export async function reopenBatchForUploads(
  db: Database,
  id: string,
  actor: Actor,
): Promise<IngestBatch> {
  const [reopened] = await db
    .update(ingestBatches)
    .set({ status: 'created', ...bump(actor) })
    .where(and(eq(ingestBatches.id, id), inArray(ingestBatches.status, ['valid', 'validating'])))
    .returning();
  if (reopened) return reopened;
  const batch = await requireBatch(db, id);
  if (!OPEN.includes(batch.status)) throw stateError(batch, 'take uploads');
  return batch;
}

/**
 * Moves the batch to `validating` and returns it; its `version` identifies the run. Allowed
 * from `created`, `invalid` and `valid`, and from a `validating` run older than
 * `VALIDATION_STALE_AFTER_SECONDS`.
 */
export async function startValidation(
  db: Database,
  id: string,
  actor: Actor,
): Promise<IngestBatch> {
  const [batch] = await db
    .update(ingestBatches)
    .set({ status: 'validating', ...bump(actor) })
    .where(
      and(
        eq(ingestBatches.id, id),
        sql`(${inArray(ingestBatches.status, [...VALIDATABLE])} or (${ingestBatches.status} = 'validating' and ${ingestBatches.updatedAt} < now() - make_interval(secs => ${VALIDATION_STALE_AFTER_SECONDS})))`,
      ),
    )
    .returning();
  if (batch) return batch;
  const current = await requireBatch(db, id);
  throw current.status === 'validating'
    ? new InvalidStateError('batch', id, current.status, 'is already being validated')
    : stateError(current, 'be validated');
}

/**
 * Records a validation run's results in one transaction: the batch status, counts and issues,
 * and its rows (replacing earlier ones). Returns the updated batch, or `undefined`, changing
 * nothing, when the run was superseded (the batch is no longer `validating` at `version`).
 */
export async function completeValidation(
  db: Database,
  batchId: string,
  version: number,
  outcome: ValidationOutcome,
): Promise<IngestBatch | undefined> {
  const okCount = outcome.rows.filter((row) => row.status === 'valid').length;
  const valid =
    outcome.issues.length === 0 && outcome.rows.length > 0 && okCount === outcome.rows.length;
  return db.transaction(async (tx) => {
    const [batch] = await tx
      .update(ingestBatches)
      .set({
        status: valid ? 'valid' : 'invalid',
        issues: [...outcome.issues],
        sheetKey: outcome.sheetKey,
        rowCount: outcome.rows.length,
        okCount,
        errorCount: outcome.rows.length - okCount,
        validatedAt: sql`now()`,
        version: sql`${ingestBatches.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(ingestBatches.id, batchId),
          eq(ingestBatches.version, version),
          eq(ingestBatches.status, 'validating'),
        ),
      )
      .returning();
    if (!batch) return undefined;
    await tx.delete(ingestRows).where(eq(ingestRows.batchId, batchId));
    for (let start = 0; start < outcome.rows.length; start += ROW_INSERT_CHUNK) {
      await tx.insert(ingestRows).values(
        outcome.rows.slice(start, start + ROW_INSERT_CHUNK).map((row) => ({
          batchId,
          rowNumber: row.row,
          status: row.status,
          data: row.data,
          errors: [...row.errors],
        })),
      );
    }
    return batch;
  });
}

/** Serializes approvals so that two batches cannot reserve the same accession numbers at once. */
const APPROVAL_LOCK = sql`select pg_advisory_xact_lock(hashtext('cdl:ingest-batch-approval'))`;

/**
 * The first accession number of the batch's rows that is now taken, by a work or file set or by
 * another approved or running batch. Validation checked this too, but other batches may have
 * been approved (and records created) since.
 *
 * Set-based, in one statement: the batch's rows (`ingest_rows_batch_id_status_idx`) are hashed
 * against the valid rows of the reserving batches, each read once by the same index, and probe
 * the unique accession indexes of works and file sets. The earlier per-row `exists` walked every
 * valid row of every batch for each sheet row, so a 5,000-row approval took 100-290 s on demo
 * (internal load-test report, Phase 2) and timed out.
 */
async function firstTakenAccession(tx: Executor, batchId: string): Promise<string | undefined> {
  const result = await tx.execute(sql`
    with mine as materialized (
      select r.data->>'workAccessionNumber' as work, r.data->>'fileAccessionNumber' as file
      from ${ingestRows} r
      where r.batch_id = ${batchId}::uuid
    ),
    reserved as materialized (
      select o.data->>'workAccessionNumber' as work, o.data->>'fileAccessionNumber' as file
      from ${ingestBatches} b join ${ingestRows} o on o.batch_id = b.id and o.status = 'valid'
      where b.id <> ${batchId}::uuid and ${inArray(sql`b.status`, [...RESERVING])}
    )
    select m.work as value from mine m
    where exists (select 1 from works t where t.accession_number = m.work)
      or m.work in (select x.work from reserved x)
    union all
    select m.file as value from mine m
    where exists (select 1 from file_sets t where t.accession_number = m.file)
      or m.file in (select x.file from reserved x)
    limit 1`);
  return rowsOf<{ value: string }>(result)[0]?.value;
}

/**
 * How an approved batch's files are processed, stored resolved on the batch at approval
 * (`ingest_batches.processing`). One option so far; each new one is optional in a request and
 * has its own default here.
 */
export interface BatchProcessingOptions {
  /**
   * Transcribe the speech of each video and audio access file (Amazon Transcribe), for search
   * and quotes; files with no audio track are never sent. Off unless asked for: scripts and bulk
   * loads never pay for it by surprise.
   */
  readonly transcribe: boolean;
}

export const DEFAULT_BATCH_PROCESSING: BatchProcessingOptions = { transcribe: false };

/**
 * The batch's processing options with every default filled in: what a request names, or what a
 * batch stored (`{}` before approval, or keys a later version added). Unknown keys are dropped.
 */
export function resolveBatchProcessing(
  given: Partial<BatchProcessingOptions> | Record<string, unknown> | undefined,
): BatchProcessingOptions {
  const transcribe = given?.transcribe;
  return {
    transcribe: typeof transcribe === 'boolean' ? transcribe : DEFAULT_BATCH_PROCESSING.transcribe,
  };
}

/**
 * What happens to each work of an approved batch once its last file set is finalized
 * (ADR 0044), and how its files are processed; absent options are off.
 */
export interface CompletionOptions {
  /** Publish the work. */
  readonly publishOnCompletion?: boolean;
  /** Add the work to this collection, after its last member. */
  readonly collectionId?: string | null;
  /** Processing options; absent keys take their defaults. */
  readonly processing?: Partial<BatchProcessingOptions>;
}

/**
 * Approves a valid batch at `expectedVersion` (If-Match), unless one of its accession numbers
 * was taken since it was validated (409: validate again), recording its completion options.
 * Approving an already approved batch at its current version changes nothing; naming options
 * other than those it was approved with is a conflict.
 */
export async function approveBatch(
  db: Database,
  id: string,
  expectedVersion: number,
  actor: Actor,
  options: CompletionOptions = {},
): Promise<{ readonly batch: IngestBatch; readonly changed: boolean }> {
  const publishOnCompletion = options.publishOnCompletion ?? false;
  const collectionId = options.collectionId ?? null;
  const processing = resolveBatchProcessing(options.processing);
  try {
    return await approve(db, id, expectedVersion, actor, options, {
      publishOnCompletion,
      collectionId,
      processing,
    });
  } catch (error) {
    if (postgresErrorOf(error)?.code === FOREIGN_KEY_VIOLATION) {
      throw new InvalidReferenceError(
        'ingest_batches_collection_id_collections_id_fk',
        `Collection ${collectionId ?? ''} does not exist`,
      );
    }
    throw error;
  }
}

async function approve(
  db: Database,
  id: string,
  expectedVersion: number,
  actor: Actor,
  given: CompletionOptions,
  options: {
    readonly publishOnCompletion: boolean;
    readonly collectionId: string | null;
    readonly processing: BatchProcessingOptions;
  },
): Promise<{ readonly batch: IngestBatch; readonly changed: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(APPROVAL_LOCK);
    const [approved] = await tx
      .update(ingestBatches)
      .set({
        status: 'approved',
        approvedAt: sql`now()`,
        approvedBy: actor.username,
        publishOnCompletion: options.publishOnCompletion,
        collectionId: options.collectionId,
        processing: options.processing,
        ...bump(actor),
      })
      .where(
        and(
          eq(ingestBatches.id, id),
          eq(ingestBatches.version, expectedVersion),
          eq(ingestBatches.status, 'valid'),
        ),
      )
      .returning();
    if (approved) {
      const taken = await firstTakenAccession(tx, id);
      if (taken !== undefined) {
        throw new ConflictError(
          'ingest_batch_accession_numbers',
          `Accession number ${taken} is now used by a record or another approved batch; ` +
            'validate this batch again',
        );
      }
      return { batch: approved, changed: true };
    }
    const batch = await requireBatch(tx, id);
    if (batch.version !== expectedVersion) {
      throw new PreconditionFailedError('batch', id, expectedVersion, batch.version);
    }
    if (APPROVED.includes(batch.status)) {
      const differs =
        (given.publishOnCompletion !== undefined &&
          given.publishOnCompletion !== batch.publishOnCompletion) ||
        (given.collectionId !== undefined && given.collectionId !== batch.collectionId) ||
        processingDiffers(given.processing, resolveBatchProcessing(batch.processing));
      if (differs) {
        throw new ConflictError(
          'ingest_batch_completion_options',
          'The batch was approved with other completion options',
        );
      }
      return { batch, changed: false };
    }
    throw stateError(batch, 'be approved before it is valid');
  });
}

/** Whether a request names a processing option other than the batch was approved with. */
function processingDiffers(
  given: Partial<BatchProcessingOptions> | undefined,
  approved: BatchProcessingOptions,
): boolean {
  if (given === undefined) return false;
  return (Object.keys(approved) as (keyof BatchProcessingOptions)[]).some(
    (key) => given[key] !== undefined && given[key] !== approved[key],
  );
}

export interface AccessionConflicts {
  /** Work accession numbers that already belong to a work. */
  readonly existingWorks: ReadonlySet<string>;
  /** File accession numbers that already belong to a file set. */
  readonly existingFileSets: ReadonlySet<string>;
  /** Work accession numbers reserved by another approved or running batch. */
  readonly reservedWorks: ReadonlySet<string>;
  /** File accession numbers reserved by another approved or running batch. */
  readonly reservedFileSets: ReadonlySet<string>;
}

/**
 * Which of the given accession numbers are taken, by existing works and file sets or by the
 * rows of other batches that are approved or running. The Data API binds no arrays, so the
 * lists travel as JSON.
 */
export async function findAccessionConflicts(
  db: Executor,
  batchId: string,
  numbers: { readonly works: readonly string[]; readonly fileSets: readonly string[] },
): Promise<AccessionConflicts> {
  const asJson = (values: readonly string[]) => JSON.stringify([...new Set(values)]);
  const workList = sql`(select jsonb_array_elements_text(${asJson(numbers.works)}::jsonb))`;
  const fileList = sql`(select jsonb_array_elements_text(${asJson(numbers.fileSets)}::jsonb))`;
  const taken = async (query: ReturnType<typeof sql>) =>
    new Set(rowsOf<{ value: string }>(await db.execute(query)).map((row) => row.value));
  const reservedBy = (field: string, list: ReturnType<typeof sql>) => sql`
    select distinct r.data->>(${field}::text) as value
    from ${ingestRows} r join ${ingestBatches} b on b.id = r.batch_id
    where b.id <> ${batchId}::uuid
      and ${inArray(sql`b.status`, [...RESERVING])}
      and r.status = 'valid'
      and r.data->>(${field}::text) in ${list}`;
  const [existingWorks, existingFileSets, reservedWorks, reservedFileSets] = await Promise.all([
    taken(sql`select accession_number as value from works where accession_number in ${workList}`),
    taken(
      sql`select accession_number as value from file_sets where accession_number in ${fileList}`,
    ),
    taken(reservedBy('workAccessionNumber', workList)),
    taken(reservedBy('fileAccessionNumber', fileList)),
  ]);
  return { existingWorks, existingFileSets, reservedWorks, reservedFileSets };
}

/** How many of the batch's rows are in each status (the batch screens' progress). */
export async function countBatchRows(
  db: Executor,
  batchId: string,
): Promise<Record<RowStatus, number>> {
  const counts = Object.fromEntries(ROW_STATUSES.map((status) => [status, 0])) as Record<
    RowStatus,
    number
  >;
  const rows = await db
    .select({ status: ingestRows.status, n: count() })
    .from(ingestRows)
    .where(eq(ingestRows.batchId, batchId))
    .groupBy(ingestRows.status);
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}
