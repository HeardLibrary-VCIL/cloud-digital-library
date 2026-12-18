import { and, asc, eq, getTableColumns, gt, sql } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import {
  ConflictError,
  FOREIGN_KEY_VIOLATION,
  InvalidReferenceError,
  NotFoundError,
  PreconditionFailedError,
  postgresErrorOf,
  UNIQUE_VIOLATION,
} from './errors.js';
import { appendOutbox, changedFields, type CollectionChange } from './outbox.js';
import { collections, collectionWorks, works, type Visibility } from './schema.js';
import { jsonValue } from './search.js';
import {
  rebuildWorkDocument,
  rebuildWorkDocuments,
  type Actor,
  type Page,
  MAX_PAGE_SIZE,
} from './works.js';

/**
 * The collection repository. Writes follow the same rule as works (version guard, outbox event
 * in the same transaction); collections have no revisions. A membership change rebuilds that
 * one work's document in the transaction. Changes that fan out to every member (rename,
 * publish, visibility, delete) rebuild the members' documents in the transaction too while the
 * collection has at most `MAX_INLINE_FANOUT` members, so the write is visible at once; the
 * outbox cascade (S11b, ADR 0042) then rebuilds every member's document whatever the size,
 * which covers larger collections and memberships that changed concurrently.
 */

/** Members up to which a collection change rebuilds their documents in its own transaction. */
export const MAX_INLINE_FANOUT = 500;

/** Rebuilds the documents of `workIds` unless there are more than `MAX_INLINE_FANOUT`. */
async function fanOut(tx: Executor, workIds: readonly string[]): Promise<void> {
  if (workIds.length > MAX_INLINE_FANOUT) return;
  await rebuildWorkDocuments(tx, workIds);
}

async function memberIds(tx: Executor, collectionId: string): Promise<string[]> {
  const rows = await tx
    .select({ workId: collectionWorks.workId })
    .from(collectionWorks)
    .where(eq(collectionWorks.collectionId, collectionId))
    // Work id order, as the cascade rebuilds: concurrent rebuilds lock documents in one order.
    .orderBy(asc(collectionWorks.workId))
    .limit(MAX_INLINE_FANOUT + 1);
  return rows.map((row) => row.workId);
}

/** Changes that alter what a member's document says about the collection. */
function fansOut(changes: CollectionChanges): boolean {
  return (
    changes.published !== undefined ||
    changes.visibility !== undefined ||
    changes.title !== undefined ||
    changes.slug !== undefined
  );
}

export type Collection = typeof collections.$inferSelect;
export type CollectionMembership = typeof collectionWorks.$inferSelect;

export interface NewCollection {
  readonly slug: string;
  readonly title: string;
  readonly description?: string | null;
  readonly visibility?: Visibility;
  readonly published?: boolean;
  readonly featured?: boolean;
  readonly representativeWorkId?: string | null;
}

/** Fields to change; absent fields keep their value, `null` clears a nullable one. */
export type CollectionChanges = Partial<NewCollection>;

function slugConflict(slug: string): ConflictError {
  return new ConflictError('collections_slug_unique', `A collection with slug ${slug} exists`);
}

/** Maps constraint violations of a collection write to repository errors. */
function translate(error: unknown, slug: string | undefined): unknown {
  const pg = postgresErrorOf(error);
  if (pg?.code === UNIQUE_VIOLATION && slug !== undefined) return slugConflict(slug);
  if (pg?.code === FOREIGN_KEY_VIOLATION) {
    return new InvalidReferenceError(
      pg.constraint ?? 'collections_representative_work_id_fk',
      'The representative work does not exist',
    );
  }
  return error;
}

async function event(
  tx: Executor,
  collection: Pick<Collection, 'id' | 'version'>,
  change: CollectionChange,
  actor: Actor,
  details: { readonly workId?: string; readonly fields?: readonly string[] } = {},
): Promise<void> {
  await appendOutbox(tx, {
    eventType: 'collection.changed',
    id: collection.id,
    version: collection.version,
    change,
    actor: actor.username,
    ...(details.workId !== undefined ? { workId: details.workId } : {}),
    ...(details.fields !== undefined ? { fields: details.fields } : {}),
  });
}

async function missOnVersion(tx: Executor, id: string, expected: number): Promise<never> {
  const [current] = await tx
    .select({ version: collections.version })
    .from(collections)
    .where(eq(collections.id, id))
    .limit(1);
  if (!current) throw new NotFoundError('collection', id);
  throw new PreconditionFailedError('collection', id, expected, current.version);
}

function columns(input: CollectionChanges) {
  return {
    ...(input.slug !== undefined ? { slug: input.slug } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.published !== undefined ? { published: input.published } : {}),
    ...(input.featured !== undefined ? { featured: input.featured } : {}),
    ...(input.representativeWorkId !== undefined
      ? { representativeWorkId: input.representativeWorkId }
      : {}),
  };
}

export async function createCollection(
  db: Database,
  input: NewCollection,
  actor: Actor,
): Promise<Collection> {
  try {
    return await db.transaction(async (tx) => {
      const [collection] = await tx
        .insert(collections)
        .values({
          ...columns(input),
          slug: input.slug,
          title: input.title,
          createdBy: actor.username,
          updatedBy: actor.username,
        })
        .onConflictDoNothing({ target: collections.slug })
        .returning();
      if (!collection) throw slugConflict(input.slug);
      await event(tx, collection, 'created', actor);
      return collection;
    });
  } catch (error) {
    throw translate(error, input.slug);
  }
}

export async function updateCollection(
  db: Database,
  id: string,
  expectedVersion: number,
  changes: CollectionChanges,
  actor: Actor,
): Promise<Collection> {
  try {
    return await db.transaction(async (tx) => {
      const [collection] = await tx
        .update(collections)
        .set({
          ...columns(changes),
          version: sql`${collections.version} + 1`,
          updatedAt: sql`now()`,
          updatedBy: actor.username,
        })
        .where(and(eq(collections.id, id), eq(collections.version, expectedVersion)))
        .returning();
      if (!collection) return missOnVersion(tx, id, expectedVersion);
      if (fansOut(changes)) await fanOut(tx, await memberIds(tx, id));
      await event(tx, collection, 'updated', actor, { fields: changedFields(changes) });
      return collection;
    });
  } catch (error) {
    throw translate(error, changes.slug);
  }
}

/** Deletes the collection and its memberships (never the member works). */
export async function deleteCollection(
  db: Database,
  id: string,
  expectedVersion: number,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Read before the delete cascades the memberships away; a document can also still list the
    // collection without a membership row (a stale read model), hence the facet.
    const members = rowsOf<{ id: string }>(
      await tx.execute(sql`
      select work_id as id from collection_works where collection_id = ${id}::uuid
      union
      select work_id as id from work_documents where facet_collections @> array[${id}::text]
      order by id
      limit ${MAX_INLINE_FANOUT + 1}`),
    );
    const [deleted] = await tx
      .delete(collections)
      .where(and(eq(collections.id, id), eq(collections.version, expectedVersion)))
      .returning({ id: collections.id, version: collections.version });
    if (!deleted) return missOnVersion(tx, id, expectedVersion);
    await fanOut(
      tx,
      members.map((row) => row.id),
    );
    await event(tx, deleted, 'deleted', actor);
  });
}

export async function getCollection(db: Executor, id: string): Promise<Collection | undefined> {
  const [collection] = await db.select().from(collections).where(eq(collections.id, id)).limit(1);
  return collection;
}

/** A collection as lists show it: with its member count and up to two thumbnails. */
export interface CollectionSummary extends Collection {
  readonly workCount: number;
  /**
   * File sets with an image pyramid, for thumbnails: the representative work's first, then the
   * members' in collection order. A work's image is its representative file set, else its first
   * access file (as on the dashboard).
   */
  readonly thumbnailFileSetIds: string[];
}

const LIST_THUMBNAILS = 2;

// The outer row is named `collections.…` in the SQL text: in a one-table select drizzle renders
// `${collections.id}` as a bare "id", which the inner `works` scope would capture.

const workCount = sql<number>`(
  select count(*) from collection_works as cw where cw.collection_id = collections.id
)`.mapWith(Number);

const thumbnailFileSetIds = sql<string>`coalesce((
  select json_agg(t.id) from (
    select images.id from (
      select coalesce(
          (select fs.id from file_sets as fs
            where fs.id = w.representative_file_set_id and fs.pyramid_key is not null),
          (select fs.id from file_sets as fs
            where fs.work_id = w.id and fs.role = 'A' and fs.pyramid_key is not null
            order by fs.rank limit 1)
        ) as id,
        coalesce(w.id = collections.representative_work_id, false) as representative,
        cw.position
      from works as w
      left join collection_works as cw
        on cw.work_id = w.id and cw.collection_id = collections.id
      where w.id = collections.representative_work_id or cw.collection_id is not null
    ) as images
    where images.id is not null
    order by images.representative desc, images.position nulls last
    limit ${LIST_THUMBNAILS}
  ) as t
), '[]'::json)::text`;

/** Collections in id order (UUIDv7: creation order to the millisecond), keyset-paginated after `after`. */
export async function listCollections(
  db: Executor,
  options: { readonly after?: string | undefined; readonly limit: number },
): Promise<Page<CollectionSummary>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  const rows = await db
    .select({ ...getTableColumns(collections), workCount, thumbnailFileSetIds })
    .from(collections)
    .where(options.after !== undefined ? gt(collections.id, options.after) : undefined)
    .orderBy(asc(collections.id))
    .limit(limit + 1);
  return {
    items: rows.slice(0, limit).map((row) => ({
      ...row,
      thumbnailFileSetIds: jsonValue(row.thumbnailFileSetIds) as string[],
    })),
    hasMore: rows.length > limit,
  };
}

async function requireBoth(tx: Executor, collectionId: string, workId: string) {
  const [collection] = await tx
    .select({ id: collections.id, version: collections.version })
    .from(collections)
    .where(eq(collections.id, collectionId))
    .limit(1);
  if (!collection) throw new NotFoundError('collection', collectionId);
  const [work] = await tx.select({ id: works.id }).from(works).where(eq(works.id, workId));
  if (!work) throw new NotFoundError('work', workId);
  return collection;
}

/**
 * Adds a work to a collection, at `position` or after the last member; for an existing member,
 * moves it when `position` is given. `created` tells the two apart.
 */
export async function addCollectionWork(
  db: Database,
  collectionId: string,
  workId: string,
  position: number | undefined,
  actor: Actor,
): Promise<{ readonly membership: CollectionMembership; readonly created: boolean }> {
  return db.transaction(async (tx) => {
    const collection = await requireBoth(tx, collectionId, workId);
    const [existing] = await tx
      .select()
      .from(collectionWorks)
      .where(
        and(eq(collectionWorks.collectionId, collectionId), eq(collectionWorks.workId, workId)),
      )
      .limit(1);
    if (existing && (position === undefined || position === existing.position)) {
      return { membership: existing, created: false };
    }
    const nextPosition = sql<number>`(select coalesce(max(${collectionWorks.position}), 0) + 1 from ${collectionWorks} where ${collectionWorks.collectionId} = ${collectionId}::uuid)`;
    const [membership] = existing
      ? await tx
          .update(collectionWorks)
          .set({ position: position ?? existing.position })
          .where(
            and(eq(collectionWorks.collectionId, collectionId), eq(collectionWorks.workId, workId)),
          )
          .returning()
      : await tx
          .insert(collectionWorks)
          .values({ collectionId, workId, position: position ?? nextPosition })
          .returning();
    if (!membership) throw new Error('membership write returned no row');
    // The document lists collections, not positions: only a new member changes it.
    if (!existing) await rebuildWorkDocument(tx, workId);
    await event(tx, collection, existing ? 'member-moved' : 'member-added', actor, { workId });
    return { membership, created: !existing };
  });
}

/** Removes a work from a collection; 404 when it was not a member. */
export async function removeCollectionWork(
  db: Database,
  collectionId: string,
  workId: string,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const collection = await requireBoth(tx, collectionId, workId);
    const removed = await tx
      .delete(collectionWorks)
      .where(
        and(eq(collectionWorks.collectionId, collectionId), eq(collectionWorks.workId, workId)),
      )
      .returning({ workId: collectionWorks.workId });
    if (removed.length === 0) throw new NotFoundError('membership', `${collectionId}/${workId}`);
    await rebuildWorkDocument(tx, workId);
    await event(tx, collection, 'member-removed', actor, { workId });
  });
}
