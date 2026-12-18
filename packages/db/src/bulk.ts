import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import { NotFoundError } from './errors.js';
import { works } from './schema.js';
import { rebuildWorkDocuments, type Actor } from './works.js';

/**
 * Bulk publication and collection membership (ADR 0044): "publish these works", "add the works
 * of this batch to this collection". A request runs pages of `BULK_PAGE_SIZE` works in work id
 * order, one transaction each, until the selection is done or its time budget is spent; it then
 * returns a continuation (the last work id) that the next request resumes after.
 *
 * Each page is set-based: one statement locks the page's works in id order (`FOR NO KEY
 * UPDATE`, the lock an update takes, so concurrent writes lock them in one order), changes them,
 * snapshots their revisions and appends their outbox events, then one statement rebuilds their
 * search documents. A work already in the requested state is left alone (no version, revision
 * or event), so a replayed or restarted request changes nothing it already changed.
 *
 * The events are those of the single-work writes, one per changed work: `work.changed updated`
 * with `fields: ['published']`, and `collection.changed member-added` or `member-removed` with
 * the `workId`. The cascade, the CloudFront invalidator and the embedder need nothing new.
 *
 * Optimistic concurrency: bulk writes take no versions. They set one field (or one membership)
 * to a value, idempotently, and each work they change gets a new version, so an edit based on an
 * earlier read fails with 412 and is read again rather than overwriting it.
 */

/** Works per transaction: four statements, as many rows as the collection cascade's pages. */
export const BULK_PAGE_SIZE = 500;
/** Work ids one request may name. */
export const MAX_BULK_WORK_IDS = 5_000;

/** The works a bulk request applies to: these ids, or every work a batch created. */
export type BulkSelection = { readonly workIds: readonly string[] } | { readonly batchId: string };

export interface BulkPageRequest {
  readonly selection: BulkSelection;
  /** Resume after this work id (the previous page's `next`). */
  readonly after?: string | undefined;
  readonly actor: Actor;
  readonly limit?: number;
}

export interface BulkPage {
  /** Works of the selection this page reached. */
  readonly matched: number;
  /** Of those, the works this page changed (the others were already as requested). */
  readonly changed: number;
  /** Requested ids in this page that are no works (`workIds` selections). */
  readonly missing: readonly string[];
  /** Where the next page starts; absent when this was the last. */
  readonly next?: string;
}

const json = (value: unknown) => JSON.stringify(value);
const idList = (ids: readonly string[]) =>
  sql`(select jsonb_array_elements_text(${json(ids)}::jsonb)::uuid)`;

interface SelectedPage {
  /** Existing works of the page, in id order. */
  readonly ids: readonly string[];
  readonly missing: readonly string[];
  readonly next?: string;
}

/** The next page of the selection after `after`: its existing works, in id order. */
async function selectPage(
  tx: Executor,
  selection: BulkSelection,
  after: string | undefined,
  limit: number,
): Promise<SelectedPage> {
  if ('workIds' in selection) {
    const sorted = [...new Set(selection.workIds.map((id) => id.toLowerCase()))].sort();
    const rest = after === undefined ? sorted : sorted.filter((id) => id > after);
    const page = rest.slice(0, limit);
    const found = new Set(
      page.length === 0
        ? []
        : rowsOf<{ id: string }>(
            await tx.execute(sql`select id from works where id in ${idList(page)}`),
          ).map((row) => row.id),
    );
    const last = page.at(-1);
    return {
      ids: page.filter((id) => found.has(id)),
      missing: page.filter((id) => !found.has(id)),
      ...(rest.length > limit && last !== undefined ? { next: last } : {}),
    };
  }
  const batch = rowsOf<{ id: string }>(
    await tx.execute(sql`select id from ingest_batches where id = ${selection.batchId}::uuid`),
  );
  if (batch.length === 0) throw new NotFoundError('batch', selection.batchId);
  // The works the batch's rows created (a work's rows share it); deleted works' rows are null.
  const rows = rowsOf<{ id: string }>(
    await tx.execute(sql`
      select distinct r.work_id as id from ingest_rows as r
      where r.batch_id = ${selection.batchId}::uuid and r.work_id is not null
        ${after !== undefined ? sql`and r.work_id > ${after}::uuid` : sql``}
      order by r.work_id
      limit ${limit + 1}`),
  );
  const ids = rows.slice(0, limit).map((row) => row.id);
  const last = ids.at(-1);
  return { ids, missing: [], ...(rows.length > limit && last !== undefined ? { next: last } : {}) };
}

/**
 * The `work_revisions` snapshot of the works row `alias`, built in SQL as `revisionSnapshot`
 * builds it in TypeScript (camelCase keys, ISO 8601 timestamps in UTC to the millisecond), so a
 * page's snapshots never travel through the Data API's 1 MiB responses.
 */
export function revisionSnapshotSql(alias: string): SQL {
  const fields = Object.entries(getTableColumns(works)).map(([key, column]) => {
    const ref = sql.raw(`${alias}."${column.name}"`);
    const value =
      column.columnType === 'PgTimestamp'
        ? sql`to_char(${ref} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
        : ref;
    return sql`${sql.raw(`'${key}'`)}, ${value}`;
  });
  return sql`jsonb_build_object(${sql.join(fields, sql`, `)})`;
}

async function inTransaction(
  db: Database,
  request: BulkPageRequest,
  change: (tx: Executor, ids: readonly string[]) => Promise<readonly string[]>,
): Promise<BulkPage> {
  const limit = request.limit ?? BULK_PAGE_SIZE;
  return db.transaction(async (tx) => {
    const page = await selectPage(tx, request.selection, request.after, limit);
    const changed = page.ids.length === 0 ? [] : await change(tx, page.ids);
    await rebuildWorkDocuments(tx, changed);
    return {
      matched: page.ids.length,
      changed: changed.length,
      missing: page.missing,
      ...(page.next !== undefined ? { next: page.next } : {}),
    };
  });
}

/**
 * Publishes (or unpublishes) the next page of the selection: every work not already so gets the
 * flag, a new version, a revision, its document rebuilt and a `work.changed updated` event with
 * `fields: ['published']`, as `updateWork` gives one work.
 */
export async function setWorksPublishedPage(
  db: Database,
  request: BulkPageRequest & { readonly published: boolean },
): Promise<BulkPage> {
  const actor = request.actor.username;
  return inTransaction(db, request, async (tx, ids) =>
    rowsOf<{ id: string }>(
      await tx.execute(sql`
        with target as (
          select w.id from works as w
          where w.id in ${idList(ids)} and w.published is distinct from ${request.published}
          order by w.id
          for no key update
        ),
        changed as (
          update works as w
          set published = ${request.published}, version = w.version + 1, updated_at = now(),
              updated_by = ${actor}
          from target as t
          where w.id = t.id
          returning w.*
        ),
        revisions as (
          insert into work_revisions (work_id, version, snapshot, created_by)
          select c.id, c.version, ${revisionSnapshotSql('c')}, ${actor} from changed as c
        ),
        events as (
          insert into outbox (aggregate, aggregate_id, aggregate_version, event_type, payload)
          select 'work', c.id, c.version, 'work.changed',
            jsonb_build_object('id', c.id, 'version', c.version, 'change', 'updated',
              'actor', ${actor}::text, 'fields', jsonb_build_array('published'))
          from changed as c
          order by c.id
        )
        select c.id from changed as c order by c.id`),
    ).map((row) => row.id),
  );
}

/**
 * Locks the collection for the page (`FOR NO KEY UPDATE`: pages of one collection, and its
 * updates and delete, wait for each other; single membership writes do not) and returns its
 * version, which `member-*` events carry.
 */
async function lockCollection(tx: Executor, collectionId: string): Promise<number> {
  const [row] = rowsOf<{ version: number }>(
    await tx.execute(
      sql`select version from collections where id = ${collectionId}::uuid for no key update`,
    ),
  );
  if (row === undefined) throw new NotFoundError('collection', collectionId);
  return row.version;
}

/** `collection.changed` events of `rows` (an alias with a `work_id` column). */
function memberEvents(
  rows: string,
  collectionId: string,
  version: number,
  change: 'member-added' | 'member-removed',
  actor: string,
): SQL {
  return sql`
    insert into outbox (aggregate, aggregate_id, aggregate_version, event_type, payload)
    select 'collection', ${collectionId}::uuid, ${version}::int, 'collection.changed',
      jsonb_build_object('id', ${collectionId}::text, 'version', ${version}::int,
        'change', ${change}::text, 'actor', ${actor}::text, 'workId', ${sql.raw(rows)}.work_id)
    from ${sql.raw(rows)}
    order by ${sql.raw(rows)}.work_id`;
}

/**
 * Adds the next page of the selection to the collection, after its last member in work id
 * order (for a batch, about sheet order: its works were created in that order). Works already
 * members keep their place. Each added work's document is rebuilt and gets a
 * `collection.changed member-added` event, as `addCollectionWork` gives one work.
 */
export async function addCollectionMembersPage(
  db: Database,
  request: BulkPageRequest & { readonly collectionId: string },
): Promise<BulkPage> {
  const id = request.collectionId;
  const actor = request.actor.username;
  return inTransaction(db, request, async (tx, ids) => {
    const version = await lockCollection(tx, id);
    return rowsOf<{ work_id: string }>(
      await tx.execute(sql`
        with base as (
          select coalesce(max(position), 0) as n from collection_works
          where collection_id = ${id}::uuid
        ),
        added as (
          insert into collection_works (collection_id, work_id, position)
          select ${id}::uuid, w.id, (select n from base) + row_number() over (order by w.id)
          from works as w
          where w.id in ${idList(ids)}
            and not exists (
              select 1 from collection_works as x
              where x.collection_id = ${id}::uuid and x.work_id = w.id)
          order by w.id
          on conflict do nothing
          returning work_id
        ),
        events as (${memberEvents('added', id, version, 'member-added', actor)})
        select work_id from added order by work_id`),
    ).map((row) => row.work_id);
  });
}

/**
 * Removes the next page of the selection from the collection; works that were not members are
 * left alone. Each removed work's document is rebuilt and gets a `collection.changed
 * member-removed` event, as `removeCollectionWork` gives one work.
 */
export async function removeCollectionMembersPage(
  db: Database,
  request: BulkPageRequest & { readonly collectionId: string },
): Promise<BulkPage> {
  const id = request.collectionId;
  const actor = request.actor.username;
  return inTransaction(db, request, async (tx, ids) => {
    const version = await lockCollection(tx, id);
    return rowsOf<{ work_id: string }>(
      await tx.execute(sql`
        with removed as (
          delete from collection_works
          where collection_id = ${id}::uuid and work_id in ${idList(ids)}
          returning work_id
        ),
        events as (${memberEvents('removed', id, version, 'member-removed', actor)})
        select work_id from removed order by work_id`),
    ).map((row) => row.work_id);
  });
}

export interface BulkOutcome {
  /** Works of the selection this request reached. */
  readonly matched: number;
  /** Works this request changed. */
  readonly changed: number;
  /** Requested ids that are no works. */
  readonly missing: readonly string[];
  /** Where the next request resumes; absent when the selection is done. */
  readonly next?: string;
}

export interface BulkRunOptions {
  /** Resume after this work id (a previous request's `next`). */
  readonly after?: string | undefined;
  /** Start no page after this many milliseconds. */
  readonly budgetMs: number;
  /** Milliseconds since the epoch (tests set it). */
  readonly now?: () => number;
}

/** Runs pages until the selection is done or the time budget is spent (at least one page). */
export async function runBulkPages(
  page: (after: string | undefined) => Promise<BulkPage>,
  options: BulkRunOptions,
): Promise<BulkOutcome> {
  const now = options.now ?? Date.now;
  const started = now();
  let after = options.after;
  let matched = 0;
  let changed = 0;
  const missing: string[] = [];
  for (;;) {
    const result = await page(after);
    matched += result.matched;
    changed += result.changed;
    missing.push(...result.missing);
    if (result.next === undefined) return { matched, changed, missing };
    after = result.next;
    if (now() - started >= options.budgetMs) return { matched, changed, missing, next: after };
  }
}
