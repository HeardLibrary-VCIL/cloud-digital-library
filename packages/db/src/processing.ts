import type { ModsRecord } from '@cdl/domain';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import { InvalidStateError, NotFoundError } from './errors.js';
import type { IngestBatch, IngestIssue, IngestRowData } from './batches.js';
import { appendOutboxEvents, type WorkChangedEvent } from './outbox.js';
import {
  fileSets,
  fileSetSteps,
  ingestBatches,
  ingestRows,
  works,
  workRevisions,
  type BatchStatus,
  type FileSetRole,
  type FileSetStepName,
  type MediaKind,
  type StepStatus,
  type WorkType,
} from './schema.js';
import { derivedFromMods, rebuildWorkDocuments, revisionSnapshot } from './works.js';

/**
 * The batch processing repository (build plan §6.1, §6.4, §6.5; ADR 0025): what the IngestBatch
 * workflow records in the database once a batch is approved.
 *
 *   approved → running (works and file sets created) → completed | completed_with_errors | failed
 *
 * Every function is idempotent, because Step Functions retries tasks and a batch may be started
 * again: works and file sets are created once per row (the row links them in the same
 * transaction), a file set's steps are recorded in `file_set_steps` and skipped once they
 * succeeded, and finalizing or failing a file set that is already final changes nothing.
 */

/** One file set to process: the Distributed Map's item (the workflow passes it to every step). */
export interface ProcessingItem {
  readonly batchId: string;
  /** Spreadsheet row of the file. */
  readonly row: number;
  readonly workId: string;
  readonly fileSetId: string;
  readonly role: FileSetRole;
  readonly workType: WorkType;
  /** Key of the upload in the ingest bucket, and its size and ETag when it was validated. */
  readonly key: string;
  readonly etag: string;
  readonly size: number;
  /** The media type validation sniffed. */
  readonly mime: string;
  /** Who approved the batch: the actor of the records processing writes. */
  readonly actor: string;
  /** The caption file the row names (video and audio access files; S16b). */
  readonly captions?: ProcessingCaptions;
}

/** A caption upload to publish with a video or audio file set: key and ETag in the ingest bucket. */
export interface ProcessingCaptions {
  readonly key: string;
  readonly etag: string;
  readonly language: string;
}

/** Works created per transaction: a few dozen statements, far below the Data API limits. */
const WORK_CHUNK = 25;
/** Rows per page when listing a batch: far below the Data API's 1 MiB response limit. */
const ROW_PAGE = 500;

export interface StartedProcessing {
  readonly batch: IngestBatch;
  /** Works and file sets this call created (0 when an earlier attempt already did). */
  readonly createdWorks: number;
  readonly createdFileSets: number;
  /** Rows that failed because their accession number was taken since approval. */
  readonly failedRows: number;
}

const json = (value: unknown) => JSON.stringify(value);

/**
 * Moves an approved batch to `running` under the execution `executionArn` and creates the works
 * and file sets of its valid rows. A batch already `running` is taken over (a retried or
 * restarted execution) and only rows without a work yet are created. Throws InvalidStateError
 * for any other status: the batch was never approved, or processing already finished.
 */
export async function startProcessing(
  db: Database,
  batchId: string,
  executionArn: string,
): Promise<StartedProcessing> {
  const [batch] = await db
    .update(ingestBatches)
    .set({
      status: 'running',
      sfnArn: executionArn,
      version: sql`case when ${ingestBatches.status} = 'running' and ${ingestBatches.sfnArn} = ${executionArn} then ${ingestBatches.version} else ${ingestBatches.version} + 1 end`,
      updatedAt: sql`now()`,
    })
    .where(
      and(eq(ingestBatches.id, batchId), inArray(ingestBatches.status, ['approved', 'running'])),
    )
    .returning();
  if (!batch) {
    const [current] = await db.select().from(ingestBatches).where(eq(ingestBatches.id, batchId));
    if (!current) throw new NotFoundError('batch', batchId);
    throw new InvalidStateError('batch', batchId, current.status, 'cannot be processed');
  }
  const actor = batch.approvedBy ?? 'ingest';

  // Rows still waiting for their work, grouped by the row that describes the work.
  const pending = new Map<number, number[]>();
  for await (const row of pageRows(db, batchId, 'valid')) {
    if (row.workId !== null || row.workRow === null) continue;
    const rows = pending.get(row.workRow) ?? [];
    rows.push(row.row);
    pending.set(row.workRow, rows);
  }
  const groups = [...pending.entries()];
  let createdWorks = 0;
  let createdFileSets = 0;
  let failedRows = 0;
  for (let start = 0; start < groups.length; start += WORK_CHUNK) {
    const result = await createWorksOfRows(db, batchId, groups.slice(start, start + WORK_CHUNK), {
      username: actor,
    });
    createdWorks += result.works;
    createdFileSets += result.fileSets;
    failedRows += result.failed;
  }
  return { batch, createdWorks, createdFileSets, failedRows };
}

interface RowHead {
  readonly row: number;
  readonly workRow: number | null;
  readonly workId: string | null;
}

/** A batch's rows of `status` in sheet order, a page at a time (only the columns needed). */
async function* pageRows(
  db: Executor,
  batchId: string,
  status: 'valid' | 'processing',
): AsyncGenerator<RowHead> {
  let after = 0;
  for (;;) {
    const page = await db
      .select({
        row: ingestRows.rowNumber,
        workRow: sql<number | null>`(${ingestRows.data} ->> 'workRow')::int`,
        workId: ingestRows.workId,
      })
      .from(ingestRows)
      .where(
        and(
          eq(ingestRows.batchId, batchId),
          eq(ingestRows.status, status),
          gt(ingestRows.rowNumber, after),
        ),
      )
      .orderBy(asc(ingestRows.rowNumber))
      .limit(ROW_PAGE);
    yield* page;
    const last = page.at(-1);
    if (last === undefined || page.length < ROW_PAGE) return;
    after = last.row;
  }
}

const rowIssue = (code: string, message: string, column?: string): IngestIssue => ({
  code,
  message,
  ...(column !== undefined ? { column } : {}),
});

/**
 * One transaction for a chunk of works: insert the works and their file sets (ranked per role in
 * sheet order, the first access file representing the work), link and mark the rows, snapshot
 * revisions, rebuild the documents and append `work.changed` events. A work or file accession
 * number taken since approval fails its rows instead.
 */
async function createWorksOfRows(
  db: Database,
  batchId: string,
  groups: readonly (readonly [workRow: number, rows: readonly number[]])[],
  actor: { readonly username: string },
): Promise<{ works: number; fileSets: number; failed: number }> {
  return db.transaction(async (tx) => {
    const numbers = groups.flatMap(([, rows]) => rows);
    const loaded = await tx
      .select({ row: ingestRows.rowNumber, data: ingestRows.data })
      .from(ingestRows)
      .where(
        and(
          eq(ingestRows.batchId, batchId),
          // Guards against a concurrent attempt that already took these rows.
          eq(ingestRows.status, 'valid'),
          sql`${ingestRows.workId} is null`,
          sql`${ingestRows.rowNumber} in (select jsonb_array_elements_text(${json(numbers)}::jsonb)::int)`,
        ),
      )
      .for('update');
    const dataOf = new Map(loaded.map((r) => [r.row, r.data]));

    const describing = groups.flatMap(([workRow, rows]) => {
      const data = dataOf.get(workRow);
      const present = rows.filter((row) => dataOf.has(row));
      return data?.work !== undefined && data.workAccessionNumber !== undefined && present.length
        ? [{ workRow, rows: present, data, work: data.work, accession: data.workAccessionNumber }]
        : [];
    });
    if (describing.length === 0) return { works: 0, fileSets: 0, failed: 0 };

    const inserted = await tx
      .insert(works)
      .values(
        describing.map((d) => ({
          accessionNumber: d.accession,
          workType: d.work.workType,
          behavior: d.work.behavior,
          visibility: d.work.visibility,
          ...derivedFromMods(d.work.mods as ModsRecord),
          createdBy: actor.username,
          updatedBy: actor.username,
        })),
      )
      .onConflictDoNothing({ target: works.accessionNumber })
      .returning({ id: works.id, accessionNumber: works.accessionNumber });
    const workIdOf = new Map(inserted.map((w) => [w.accessionNumber, w.id]));

    const failures: { row: number; issue: IngestIssue }[] = [];
    const fileRows: {
      row: number;
      workId: string;
      data: IngestRowData;
      role: FileSetRole;
      rank: number;
    }[] = [];
    for (const d of describing) {
      const workId = workIdOf.get(d.accession);
      if (workId === undefined) {
        for (const row of d.rows) {
          failures.push({
            row,
            issue: rowIssue(
              'work-exists',
              `A work with accession number ${d.accession} was created since the batch was approved`,
              'work_accession_number',
            ),
          });
        }
        continue;
      }
      const ranks: Record<FileSetRole, number> = { A: 0, P: 0 };
      for (const row of d.rows) {
        const data = dataOf.get(row);
        if (data?.role === undefined) continue;
        ranks[data.role] += 1;
        fileRows.push({ row, workId, data, role: data.role, rank: ranks[data.role] });
      }
    }

    const createdFileSets =
      fileRows.length === 0
        ? []
        : await tx
            .insert(fileSets)
            .values(
              fileRows.map((f) => ({
                workId: f.workId,
                role: f.role,
                rank: f.rank,
                accessionNumber: f.data.fileAccessionNumber ?? '',
                label: f.data.label ?? null,
                status: 'processing' as const,
              })),
            )
            .onConflictDoNothing({ target: fileSets.accessionNumber })
            .returning({ id: fileSets.id, accessionNumber: fileSets.accessionNumber });
    const fileSetIdOf = new Map(createdFileSets.map((f) => [f.accessionNumber, f.id]));

    const links: { row: number; workId: string; fileSetId: string }[] = [];
    for (const f of fileRows) {
      const fileSetId = fileSetIdOf.get(f.data.fileAccessionNumber ?? '');
      if (fileSetId === undefined) {
        failures.push({
          row: f.row,
          issue: rowIssue(
            'file-accession-exists',
            `A file set with accession number ${f.data.fileAccessionNumber ?? ''} was created ` +
              'since the batch was approved',
            'file_accession_number',
          ),
        });
      } else {
        links.push({ row: f.row, workId: f.workId, fileSetId });
      }
    }

    if (links.length > 0) {
      await tx.execute(sql`
        update ingest_rows as r
        set work_id = l."workId", file_set_id = l."fileSetId", status = 'processing',
            updated_at = now()
        from jsonb_to_recordset(${json(links)}::jsonb)
          as l("row" int, "workId" uuid, "fileSetId" uuid)
        where r.batch_id = ${batchId}::uuid and r.row_number = l."row"
      `);
    }
    if (failures.length > 0) await failRows(tx, batchId, failures);

    const workIds = [...workIdOf.values()];
    if (workIds.length > 0) {
      // The first access file represents the work (IIIF thumbnails; ADR 0022), set before the
      // first revision so version 1 is the work as created.
      const created = await tx
        .update(works)
        .set({
          representativeFileSetId: sql`(
            select f.id from file_sets as f
            where f.work_id = ${works.id} and f.role = 'A'
            order by f.rank limit 1
          )`,
        })
        .where(
          sql`${works.id} in (select jsonb_array_elements_text(${json(workIds)}::jsonb)::uuid)`,
        )
        .returning();
      await tx.insert(workRevisions).values(
        created.map((work) => ({
          workId: work.id,
          version: work.version,
          snapshot: revisionSnapshot(work),
          createdBy: actor.username,
        })),
      );
      await rebuildWorkDocuments(tx, workIds);
      await appendOutboxEvents(
        tx,
        created.map((work): WorkChangedEvent => ({
          eventType: 'work.changed',
          id: work.id,
          version: work.version,
          change: 'created',
          actor: actor.username,
        })),
      );
    }
    return { works: workIds.length, fileSets: links.length, failed: failures.length };
  });
}

/** Marks rows failed with one more error each; rows already completed are left alone. */
async function failRows(
  tx: Executor,
  batchId: string,
  failures: readonly { readonly row: number; readonly issue: IngestIssue }[],
): Promise<void> {
  await tx.execute(sql`
    update ingest_rows as r
    set status = 'failed', errors = r.errors || jsonb_build_array(f.issue), updated_at = now()
    from jsonb_to_recordset(${json(failures)}::jsonb) as f("row" int, issue jsonb)
    where r.batch_id = ${batchId}::uuid and r.row_number = f."row" and r.status <> 'completed'
  `);
}

/**
 * One page of the file sets the batch still has to process, in sheet order after row `after`:
 * the rows in `processing` whose file set is not complete yet.
 */
export async function listProcessingItems(
  db: Executor,
  batchId: string,
  options: { readonly after?: number; readonly limit?: number } = {},
): Promise<ProcessingItem[]> {
  const result = await db.execute(sql`
    select r.row_number as "row", r.work_id as "workId", r.file_set_id as "fileSetId",
           f.role, w.work_type as "workType",
           r.data -> 'file' ->> 'key' as "key", r.data -> 'file' ->> 'etag' as "etag",
           (r.data -> 'file' ->> 'size')::bigint as "size", r.data -> 'file' ->> 'mime' as "mime",
           coalesce(b.approved_by, 'ingest') as "actor",
           r.data -> 'captions' ->> 'key' as "captionsKey",
           r.data -> 'captions' ->> 'etag' as "captionsEtag",
           r.data -> 'captions' ->> 'language' as "captionsLanguage"
    from ingest_rows as r
    join ingest_batches as b on b.id = r.batch_id
    join file_sets as f on f.id = r.file_set_id
    join works as w on w.id = r.work_id
    where r.batch_id = ${batchId}::uuid and r.status = 'processing' and f.status <> 'complete'
      and r.row_number > ${options.after ?? 0}
    order by r.row_number
    limit ${options.limit ?? ROW_PAGE}
  `);
  return rowsOf<
    Omit<ProcessingItem, 'batchId' | 'size' | 'captions'> & {
      size: number | string;
      captionsKey: string | null;
      captionsEtag: string | null;
      captionsLanguage: string | null;
    }
  >(result).map(({ captionsKey, captionsEtag, captionsLanguage, ...item }) => ({
    ...item,
    batchId,
    size: Number(item.size),
    ...(captionsKey !== null && captionsEtag !== null
      ? { captions: { key: captionsKey, etag: captionsEtag, language: captionsLanguage ?? 'en' } }
      : {}),
  }));
}

/** A step's recorded result: what later steps (and a re-run) read instead of redoing the work. */
export interface StepResult {
  readonly status: Extract<StepStatus, 'succeeded' | 'skipped'>;
  readonly output: Record<string, unknown>;
}

/**
 * Records that `step` of the file set starts (one more attempt), or returns its result when it
 * already succeeded or was skipped, in which case the caller must not run it again.
 */
export async function beginStep(
  db: Executor,
  fileSetId: string,
  step: FileSetStepName,
): Promise<{ readonly done: StepResult } | { readonly attempt: number }> {
  const [begun] = await db
    .insert(fileSetSteps)
    .values({ fileSetId, step, status: 'running', attempts: 1 })
    .onConflictDoUpdate({
      target: [fileSetSteps.fileSetId, fileSetSteps.step],
      set: {
        status: 'running',
        attempts: sql`${fileSetSteps.attempts} + 1`,
        error: null,
        updatedAt: sql`now()`,
      },
      setWhere: sql`${fileSetSteps.status} not in ('succeeded', 'skipped')`,
    })
    .returning({ attempts: fileSetSteps.attempts });
  if (begun) return { attempt: begun.attempts };
  const [done] = await db
    .select({ status: fileSetSteps.status, output: fileSetSteps.output })
    .from(fileSetSteps)
    .where(and(eq(fileSetSteps.fileSetId, fileSetId), eq(fileSetSteps.step, step)));
  if (done === undefined || (done.status !== 'succeeded' && done.status !== 'skipped')) {
    throw new Error(`Step ${step} of file set ${fileSetId} is neither startable nor done`);
  }
  return { done: { status: done.status, output: done.output ?? {} } };
}

export async function completeStep(
  db: Executor,
  fileSetId: string,
  step: FileSetStepName,
  result: StepResult,
): Promise<void> {
  await db
    .update(fileSetSteps)
    .set({ status: result.status, output: result.output, error: null, updatedAt: sql`now()` })
    .where(and(eq(fileSetSteps.fileSetId, fileSetId), eq(fileSetSteps.step, step)));
}

/** A failed attempt; Step Functions may retry it, and `beginStep` then counts the next one. */
export async function failStep(
  db: Executor,
  fileSetId: string,
  step: FileSetStepName,
  error: { readonly name: string; readonly message: string },
): Promise<void> {
  await db
    .update(fileSetSteps)
    .set({ status: 'failed', error: { ...error }, updatedAt: sql`now()` })
    .where(and(eq(fileSetSteps.fileSetId, fileSetId), eq(fileSetSteps.step, step)));
}

/** What the steps found out about a file set, recorded by `finalizeFileSet`. */
export interface FileSetFacts {
  readonly mime: string;
  /** What the media type makes the file (`mediaKindOf` in @cdl/ingest). */
  readonly mediaKind: MediaKind;
  readonly size: number;
  readonly sha256: string;
  readonly md5: string;
  readonly masterKey: string;
  readonly exif: Record<string, unknown> | null;
  /** Running time of a video or audio file (S16b). */
  readonly durationMs?: number | null;
  /** What the probe step found out about a video or audio file (`MediaFacts` in @cdl/ingest). */
  readonly media?: Record<string, unknown> | null;
  /** Pages of a PDF (S16d). */
  readonly pageCount?: number | null;
  /** The file set's own image: an image's pyramid, a video's poster, a PDF's cover (its first page). */
  readonly pyramid?: {
    readonly key: string;
    readonly width: number;
    readonly height: number;
  } | null;
}

/**
 * The finalize step (plan §6.4): one transaction that records the file set's facts and marks it
 * complete, records the step, completes the row, rebuilds the work's document and appends a
 * `work.changed` event; when it was the work's last file set, it also applies the batch's
 * completion options (`completeWork`). A file set that is already complete is left alone
 * (`changed: false`).
 */
export async function finalizeFileSet(
  db: Database,
  item: Pick<ProcessingItem, 'batchId' | 'row' | 'workId' | 'fileSetId' | 'actor'>,
  facts: FileSetFacts,
): Promise<{ readonly changed: boolean }> {
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(fileSets)
      .set({
        mime: facts.mime,
        mediaKind: facts.mediaKind,
        size: facts.size,
        sha256: facts.sha256,
        md5: facts.md5,
        masterKey: facts.masterKey,
        pyramidKey: facts.pyramid?.key ?? null,
        width: facts.pyramid?.width ?? null,
        height: facts.pyramid?.height ?? null,
        pageCount: facts.pageCount ?? null,
        exif: facts.exif,
        durationMs: facts.durationMs ?? null,
        media: facts.media ?? null,
        status: 'complete',
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(fileSets.id, item.fileSetId),
          eq(fileSets.workId, item.workId),
          sql`${fileSets.status} <> 'complete'`,
        ),
      )
      .returning({ id: fileSets.id });
    const step = { fileSetId: item.fileSetId, step: 'finalize' as const };
    await tx
      .insert(fileSetSteps)
      .values({ ...step, status: 'succeeded', attempts: 1, output: {} })
      .onConflictDoUpdate({
        target: [fileSetSteps.fileSetId, fileSetSteps.step],
        set: { status: 'succeeded', error: null, updatedAt: sql`now()` },
      });
    await tx
      .update(ingestRows)
      .set({ status: 'completed', updatedAt: sql`now()` })
      .where(
        and(
          eq(ingestRows.batchId, item.batchId),
          eq(ingestRows.rowNumber, item.row),
          eq(ingestRows.fileSetId, item.fileSetId),
        ),
      );
    if (!updated) return { changed: false };
    // Locked: of two file sets of a work finalized at once, the second to lock sees the first
    // complete, so exactly one of them completes the work. `NO KEY UPDATE`, as an update takes:
    // foreign key checks of new memberships (bulk adds) do not wait for it.
    const [work] = await tx
      .select({ version: works.version })
      .from(works)
      .where(eq(works.id, item.workId))
      .for('no key update');
    await appendOutboxEvents(tx, [
      {
        eventType: 'work.changed',
        id: item.workId,
        version: work?.version ?? 1,
        change: 'file-set-added',
        actor: item.actor,
        fileSetId: item.fileSetId,
        // For consumers that only want some kinds (transcription: video and audio) and the
        // batch whose options apply, without reading the file set first.
        mediaKind: facts.mediaKind,
        batchId: item.batchId,
      },
    ]);
    await completeWork(tx, item);
    await rebuildWorkDocuments(tx, [item.workId]);
    return { changed: true };
  });
}

/**
 * The batch's completion options (ADR 0044), applied once the work has no file set left that is
 * not complete: publish it (a new version, its revision and a `work.changed updated` event with
 * `fields: ['published']`) and add it to the collection after its last member (a
 * `collection.changed member-added` event), as the single-work writes do. A work with a failed
 * file set is left for staff (the bulk endpoints can publish a batch's works later). The caller
 * holds the work's row lock and rebuilds its document afterwards.
 */
async function completeWork(
  tx: Executor,
  item: Pick<ProcessingItem, 'batchId' | 'workId' | 'actor'>,
): Promise<void> {
  const [options] = await tx
    .select({
      publish: ingestBatches.publishOnCompletion,
      collectionId: ingestBatches.collectionId,
    })
    .from(ingestBatches)
    .where(eq(ingestBatches.id, item.batchId));
  if (options === undefined || (!options.publish && options.collectionId === null)) return;
  const [unfinished] = await tx
    .select({ id: fileSets.id })
    .from(fileSets)
    .where(and(eq(fileSets.workId, item.workId), sql`${fileSets.status} <> 'complete'`))
    .limit(1);
  if (unfinished !== undefined) return;

  if (options.publish) {
    const [published] = await tx
      .update(works)
      .set({
        published: true,
        version: sql`${works.version} + 1`,
        updatedAt: sql`now()`,
        updatedBy: item.actor,
      })
      .where(and(eq(works.id, item.workId), eq(works.published, false)))
      .returning();
    if (published) {
      await tx.insert(workRevisions).values({
        workId: published.id,
        version: published.version,
        snapshot: revisionSnapshot(published),
        createdBy: item.actor,
      });
      await appendOutboxEvents(tx, [
        {
          eventType: 'work.changed',
          id: published.id,
          version: published.version,
          change: 'updated',
          actor: item.actor,
          fields: ['published'],
        },
      ]);
    }
  }

  if (options.collectionId !== null) {
    const collectionId = options.collectionId;
    const [added] = rowsOf<{ version: number }>(
      await tx.execute(sql`
        with added as (
          insert into collection_works (collection_id, work_id, position)
          select c.id, ${item.workId}::uuid, (
            select coalesce(max(position), 0) + 1 from collection_works
            where collection_id = c.id)
          from collections as c
          where c.id = ${collectionId}::uuid
          on conflict do nothing
          returning collection_id
        )
        select c.version from collections as c join added as a on a.collection_id = c.id`),
    );
    if (added !== undefined) {
      await appendOutboxEvents(tx, [
        {
          eventType: 'collection.changed',
          id: collectionId,
          version: added.version,
          change: 'member-added',
          actor: item.actor,
          workId: item.workId,
        },
      ]);
    }
  }
}

/**
 * The mark-failed step (the workflow's Catch): the file set is `failed` and its row `failed` with
 * `issue`. A file set that is already complete is left alone.
 */
export async function markFileSetFailed(
  db: Database,
  item: Pick<ProcessingItem, 'batchId' | 'row' | 'fileSetId'>,
  issue: IngestIssue,
): Promise<{ readonly changed: boolean }> {
  return db.transaction(async (tx) => {
    const [failed] = await tx
      .update(fileSets)
      .set({ status: 'failed', updatedAt: sql`now()` })
      .where(and(eq(fileSets.id, item.fileSetId), sql`${fileSets.status} <> 'complete'`))
      .returning({ id: fileSets.id });
    if (!failed) return { changed: false };
    await failRows(tx, item.batchId, [{ row: item.row, issue }]);
    return { changed: true };
  });
}

export interface FinishOptions {
  /** S3 key of the Distributed Map's result manifest (the batch report). */
  readonly reportKey?: string | null;
  /** Set when the workflow itself failed (not one of its file sets). */
  readonly failure?: IngestIssue;
}

/**
 * Ends processing: rows that never finished are failed (`not-processed`), the counts are
 * recomputed from the rows, and the batch becomes `completed`, `completed_with_errors` (some row
 * failed) or `failed` (the workflow failed). Only a `running` (or, when the workflow failed
 * before starting, `approved`) batch changes; otherwise the batch is returned as it is.
 */
export async function finishProcessing(
  db: Database,
  batchId: string,
  options: FinishOptions = {},
): Promise<IngestBatch> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(ingestBatches)
      .where(eq(ingestBatches.id, batchId))
      .for('update');
    if (!locked) throw new NotFoundError('batch', batchId);
    if (locked.status !== 'running' && locked.status !== 'approved') return locked;

    const leftover = rowIssue(
      'not-processed',
      options.failure !== undefined
        ? `Processing stopped before this row finished: ${options.failure.message}`
        : 'Processing ended before this row finished',
    );
    await tx.execute(sql`
      update file_sets as f set status = 'failed', updated_at = now()
      from ingest_rows as r
      where r.batch_id = ${batchId}::uuid and r.file_set_id = f.id
        and r.status in ('valid', 'processing') and f.status <> 'complete'
    `);
    const complete = sql`exists (select 1 from file_sets as f
      where f.id = r.file_set_id and f.status = 'complete')`;
    await tx.execute(sql`
      update ingest_rows as r
      set status = case when ${complete} then 'completed' else 'failed' end,
          errors = case when ${complete} then r.errors
                        else r.errors || jsonb_build_array(${json(leftover)}::jsonb) end,
          updated_at = now()
      where r.batch_id = ${batchId}::uuid and r.status in ('valid', 'processing')
    `);
    const counts = await tx
      .select({ status: ingestRows.status, n: sql<number>`count(*)::int` })
      .from(ingestRows)
      .where(eq(ingestRows.batchId, batchId))
      .groupBy(ingestRows.status);
    const count = (status: string) => counts.find((c) => c.status === status)?.n ?? 0;
    const completed = count('completed');
    const failed = count('failed');
    const status: BatchStatus =
      options.failure !== undefined ? 'failed' : failed > 0 ? 'completed_with_errors' : 'completed';
    const [finished] = await tx
      .update(ingestBatches)
      .set({
        status,
        okCount: completed,
        errorCount: failed,
        reportKey: options.reportKey ?? locked.reportKey,
        issues: options.failure !== undefined ? [...locked.issues, options.failure] : locked.issues,
        version: sql`${ingestBatches.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(ingestBatches.id, batchId))
      .returning();
    if (!finished) throw new NotFoundError('batch', batchId);
    return finished;
  });
}

/** The recorded steps of a file set, in workflow order (for tests and the batches UI). */
export async function listFileSetSteps(db: Executor, fileSetId: string) {
  const rows = await db.select().from(fileSetSteps).where(eq(fileSetSteps.fileSetId, fileSetId));
  // The order the workflow runs them in (S16: media steps before the cover or poster pyramid).
  const order = [
    'mime',
    'digest',
    'exif',
    'master',
    'probe',
    'transcode',
    'pages',
    'pyramid',
    'text',
    'poster',
    'finalize',
  ];
  return rows.sort((a, b) => order.indexOf(a.step) - order.indexOf(b.step));
}
