import { sql } from 'drizzle-orm';
import { rowsOf, type Database } from './client.js';
import { appendOutboxEvents } from './outbox.js';
import { rebuildWorkDocuments } from './works.js';

/**
 * The collection cascade's side of the database (S11b, ADR 0042). A work's search document lists
 * the published, public collections it belongs to (titles at weight C, `facet_collections`,
 * `doc.collections`), so a collection's rename, publish, unpublish, visibility change or delete
 * changes every member's document. The cascade rebuilds them from current rows, a page per
 * transaction, and records one `work.changed document-rebuilt` per rebuilt work.
 *
 * Which documents: every member's (`collection_works`), and every one that still lists the
 * collection (`facet_collections`, GIN indexed: after a delete the memberships are gone). Members
 * are rebuilt even when the write already rebuilt them inline or the collection is unlisted: an
 * unpublished collection's members changed too, and their `document-rebuilt` events are what
 * invalidates their cached manifests and search (found live on demo, ADR 0042). Both sets are
 * read when the page runs, so a replayed, late or out-of-order event converges on the current
 * state.
 */

/** Documents rebuilt per transaction: one statement each for the page, rebuild and events. */
export const CASCADE_PAGE_SIZE = 500;

export interface CascadePageRequest {
  readonly collectionId: string;
  /** Resume after this work id (the previous page's `next`). */
  readonly after?: string | undefined;
  /** The user whose collection change started the cascade, for the events. */
  readonly actor: string;
  readonly limit?: number;
}

export interface CascadePage {
  /** Works whose documents were rebuilt, in id order. */
  readonly workIds: readonly string[];
  /** Where the next page starts; absent when this was the last. */
  readonly next?: string;
}

/**
 * Rebuilds the next page of documents that list, or should list, the collection, in work id
 * order (so concurrent cascades lock documents in the same order), and appends their
 * `document-rebuilt` events in the same transaction.
 */
export async function rebuildCollectionDocumentsPage(
  db: Database,
  request: CascadePageRequest,
): Promise<CascadePage> {
  const limit = request.limit ?? CASCADE_PAGE_SIZE;
  const id = request.collectionId;
  return db.transaction(async (tx) => {
    const rows = rowsOf<{ id: string; version: number }>(
      await tx.execute(sql`
        select w.id, w.version from works as w
        where w.id in (
          select cw.work_id from collection_works as cw where cw.collection_id = ${id}::uuid
          union
          select d.work_id from work_documents as d
            where d.facet_collections @> array[${id}::text]
        )
        ${request.after !== undefined ? sql`and w.id > ${request.after}::uuid` : sql``}
        order by w.id
        limit ${limit}`),
    );
    const workIds = rows.map((row) => row.id);
    await rebuildWorkDocuments(tx, workIds);
    await appendOutboxEvents(
      tx,
      rows.map((row) => ({
        eventType: 'work.changed' as const,
        id: row.id,
        version: row.version,
        change: 'document-rebuilt' as const,
        actor: request.actor,
        collectionId: id,
      })),
    );
    const last = workIds.at(-1);
    return { workIds, ...(workIds.length === limit && last !== undefined ? { next: last } : {}) };
  });
}
