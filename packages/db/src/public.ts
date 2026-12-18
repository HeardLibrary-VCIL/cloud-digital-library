import type { ModsRecord } from '@cdl/domain';
import { sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import { MAX_PAGE_SIZE, type Page } from './works.js';
import type { WorkBehavior, WorkType } from './schema.js';
import { hasOwnImage } from './iiif.js';
import { jsonValue, publicCollectionsJson, type SearchCollection } from './search.js';

/**
 * Anonymous reads for the Public API (build plan §6.6; ADR 0021). A work is public when its
 * document says so (published and `visibility = 'public'`); a collection when it is published
 * and public. Anything else reads as missing, so callers answer 404 without telling a private
 * record from an absent one. Collection names and visibility are read fresh, not from the
 * (possibly not yet cascaded) document.
 */

export interface PublicWork {
  readonly id: string;
  readonly accessionNumber: string;
  readonly title: string | null;
  readonly workType: WorkType;
  readonly behavior: WorkBehavior | null;
  readonly yearStart: number | null;
  readonly yearEnd: number | null;
  readonly representativeFileSetId: string | null;
  readonly collections: SearchCollection[];
  readonly mods: ModsRecord;
  readonly profileVersion: string;
  readonly updatedAt: string;
}

export interface PublicCollection {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string | null;
  readonly featured: boolean;
  /** Null unless the representative work is itself public. */
  readonly representativeWorkId: string | null;
  /** Public member works. */
  readonly workCount: number;
  /**
   * Up to four images for cards, from public works only: the representative work's first,
   * then the members' in collection order. A work's image is its thumbnail in the IIIF
   * manifest (the representative file set if it has an image, else the first that does).
   */
  readonly thumbnailFileSetIds: string[];
  readonly updatedAt: string;
}

export const PUBLIC_COLLECTION_THUMBNAILS = 4;

/** Keyset position of the collection list (title, then id). */
export interface CollectionPosition {
  readonly title: string;
  readonly id: string;
}

/** Timestamps come back as JSON text in the session time zone; normalize to ISO 8601 UTC. */
function iso(value: string): string {
  return new Date(value).toISOString();
}

export async function getPublicWork(db: Executor, id: string): Promise<PublicWork | undefined> {
  const result = await db.execute(sql`
    select json_build_object(
      'id', d.work_id,
      'accessionNumber', d.doc ->> 'accessionNumber',
      'title', d.doc ->> 'title',
      'workType', d.doc ->> 'workType',
      'behavior', d.doc ->> 'behavior',
      'yearStart', d.year_start,
      'yearEnd', d.year_end,
      'representativeFileSetId', d.doc ->> 'representativeFileSetId',
      'collections', ${publicCollectionsJson(sql`d.facet_collections`)},
      'mods', d.doc -> 'mods',
      'profileVersion', d.doc ->> 'profileVersion',
      'updatedAt', d.doc ->> 'updatedAt'
    )::text as work
    from work_documents as d
    where d.work_id = ${id}::uuid and d.is_public
  `);
  const [row] = rowsOf<{ work: string }>(result);
  if (row === undefined) return undefined;
  const work = jsonValue(row.work) as PublicWork;
  return { ...work, updatedAt: iso(work.updatedAt) };
}

/** The IIIF thumbnail of work `w`: its representative file set if it has an image, else the first. */
const thumbnailId = sql`(
  select f.id from file_sets as f
  where ${hasOwnImage(sql`w.id`)}
  order by (f.id = w.representative_file_set_id) is true desc, f.rank, f.id
  limit 1
)`;

const collectionJson = sql`json_build_object(
  'id', c.id,
  'slug', c.slug,
  'title', c.title,
  'description', c.description,
  'featured', c.featured,
  'representativeWorkId', (
    select d.work_id from work_documents as d where d.work_id = c.representative_work_id and d.is_public
  ),
  'workCount', (
    select count(*)
    from collection_works as cw
    join work_documents as d on d.work_id = cw.work_id and d.is_public
    where cw.collection_id = c.id
  ),
  'thumbnailFileSetIds', (
    select coalesce(json_agg(t.id order by t.representative desc, t.position, t.work_id), '[]'::json)
    from (
      select * from (
        select ${thumbnailId} as id, true as representative, 0 as position, w.id as work_id
        from works as w
        join work_documents as d on d.work_id = w.id and d.is_public
        where w.id = c.representative_work_id
      ) as r
      where r.id is not null
      union all
      (
        select ${thumbnailId}, false, cw.position, w.id
        from collection_works as cw
        join works as w on w.id = cw.work_id
        join work_documents as d on d.work_id = w.id and d.is_public
        where cw.collection_id = c.id and w.id is distinct from c.representative_work_id
          and exists (select 1 from file_sets as f where ${hasOwnImage(sql`w.id`)})
        order by cw.position, w.id
        limit ${PUBLIC_COLLECTION_THUMBNAILS}
      )
      order by representative desc, position, work_id
      limit ${PUBLIC_COLLECTION_THUMBNAILS}
    ) as t
  ),
  'updatedAt', c.updated_at
)::text`;

function toCollection(text: string): PublicCollection {
  const collection = jsonValue(text) as PublicCollection;
  return { ...collection, updatedAt: iso(collection.updatedAt) };
}

async function readPublicCollection(
  db: Executor,
  match: SQL,
): Promise<PublicCollection | undefined> {
  const result = await db.execute(sql`
    select ${collectionJson} as collection
    from collections as c
    where ${match} and c.published and c.visibility = 'public'
  `);
  const [row] = rowsOf<{ collection: string }>(result);
  return row === undefined ? undefined : toCollection(row.collection);
}

export function getPublicCollection(
  db: Executor,
  id: string,
): Promise<PublicCollection | undefined> {
  return readPublicCollection(db, sql`c.id = ${id}::uuid`);
}

export function getPublicCollectionBySlug(
  db: Executor,
  slug: string,
): Promise<PublicCollection | undefined> {
  return readPublicCollection(db, sql`c.slug = ${slug}`);
}

/**
 * Published, public collections by title (then id), keyset-paginated after `after`; only
 * featured (or only other) ones when `featured` is given.
 */
export async function listPublicCollections(
  db: Executor,
  options: {
    readonly after?: CollectionPosition | undefined;
    readonly featured?: boolean | undefined;
    readonly limit: number;
  },
): Promise<Page<PublicCollection>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  const { after, featured } = options;
  const result = await db.execute(sql`
    select ${collectionJson} as collection
    from collections as c
    where c.published and c.visibility = 'public'
      and ${featured === undefined ? sql`true` : sql`c.featured = ${featured}`}
      and ${after ? sql`(c.title, c.id) > (${after.title}, ${after.id}::uuid)` : sql`true`}
    order by c.title, c.id
    limit ${limit + 1}
  `);
  const rows = rowsOf<{ collection: string }>(result).map((row) => toCollection(row.collection));
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}
