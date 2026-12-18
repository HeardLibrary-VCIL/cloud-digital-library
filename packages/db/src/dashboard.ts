import { sql } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import type { BatchStatus, Visibility } from './schema.js';
import { jsonValue } from './search.js';

/**
 * The staff home page in one statement (one Data API round trip): catalogue counts, what needs
 * someone's attention, the latest edits and the newest collections. Thumbnails are file-set ids
 * with an image pyramid (the work's representative file set, else its first access file).
 */

/** Batch states that wait on a person: fix and revalidate, approve, or look at failures. */
export const ATTENTION_BATCH_STATUSES = [
  'invalid',
  'valid',
  'completed_with_errors',
  'failed',
] as const satisfies readonly BatchStatus[];

export interface DashboardWork {
  readonly id: string;
  readonly accessionNumber: string;
  readonly title: string | null;
  readonly visibility: Visibility;
  readonly published: boolean;
  readonly version: number;
  readonly updatedAt: string;
  readonly thumbnailFileSetId: string | null;
}

export interface DashboardCollection {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly published: boolean;
  readonly workCount: number;
  readonly updatedAt: string;
  readonly thumbnailFileSetId: string | null;
}

export interface DashboardBatch {
  readonly id: string;
  readonly label: string | null;
  readonly status: BatchStatus;
  readonly rowCount: number;
  readonly errorCount: number;
  readonly updatedAt: string;
}

export interface Dashboard {
  readonly works: {
    readonly total: number;
    readonly published: number;
    readonly public: number;
    readonly institution: number;
    readonly private: number;
  };
  readonly collections: { readonly total: number; readonly published: number };
  readonly fileSets: { readonly total: number; readonly withImage: number };
  readonly attention: {
    readonly batches: DashboardBatch[];
    readonly unpublishedCollections: DashboardCollection[];
    readonly unpublishedWorks: DashboardWork[];
  };
  readonly recentWorks: DashboardWork[];
  readonly recentCollections: DashboardCollection[];
}

/** Rows per list on the home page. */
const LIST = 5;

const workThumbnail = sql`coalesce(
  (select fs.id from file_sets as fs
    where fs.id = w.representative_file_set_id and fs.pyramid_key is not null),
  (select fs.id from file_sets as fs
    where fs.work_id = w.id and fs.role = 'A' and fs.pyramid_key is not null
    order by fs.rank limit 1)
)`;

const workJson = sql`json_build_object(
  'id', w.id,
  'accessionNumber', w.accession_number,
  'title', mods_display_title(w.mods),
  'visibility', w.visibility,
  'published', w.published,
  'version', w.version,
  'updatedAt', w.updated_at,
  'thumbnailFileSetId', ${workThumbnail}
)`;

const collectionJson = sql`json_build_object(
  'id', c.id,
  'slug', c.slug,
  'title', c.title,
  'published', c.published,
  'workCount', (select count(*) from collection_works as cw where cw.collection_id = c.id),
  'updatedAt', c.updated_at,
  'thumbnailFileSetId', (
    select t.id from (
      select ${workThumbnail} as id,
        coalesce(w.id = c.representative_work_id, false) as representative,
        cw.position
      from works as w
      left join collection_works as cw on cw.work_id = w.id and cw.collection_id = c.id
      where w.id = c.representative_work_id or cw.collection_id is not null
    ) as t
    where t.id is not null
    order by t.representative desc, t.position nulls last
    limit 1
  )
)`;

function list(query: ReturnType<typeof sql>) {
  return sql`coalesce((select json_agg(x.item) from (${query}) as x), '[]'::json)`;
}

const iso = (value: string) => new Date(value).toISOString();

export async function getDashboard(db: Executor): Promise<Dashboard> {
  const attentionStatuses = sql.join(
    ATTENTION_BATCH_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const result = await db.execute(sql`
    select json_build_object(
      'works', (
        select json_build_object(
          'total', count(*),
          'published', count(*) filter (where published),
          'public', count(*) filter (where visibility = 'public'),
          'institution', count(*) filter (where visibility = 'institution'),
          'private', count(*) filter (where visibility = 'private')
        ) from works
      ),
      'collections', (
        select json_build_object('total', count(*), 'published', count(*) filter (where published))
        from collections
      ),
      'fileSets', (
        select json_build_object(
          'total', count(*),
          'withImage', count(*) filter (where pyramid_key is not null)
        ) from file_sets
      ),
      'attention', json_build_object(
        'batches', ${list(sql`
          select json_build_object(
            'id', b.id,
            'label', b.label,
            'status', b.status,
            'rowCount', b.row_count,
            'errorCount', b.error_count,
            'updatedAt', b.updated_at
          ) as item
          from ingest_batches as b
          where b.status in (${attentionStatuses})
          order by b.updated_at desc, b.id desc
          limit ${LIST}
        `)},
        'unpublishedCollections', ${list(sql`
          select ${collectionJson} as item
          from collections as c
          where not c.published
          order by c.updated_at desc, c.id desc
          limit ${LIST}
        `)},
        'unpublishedWorks', ${list(sql`
          select ${workJson} as item
          from works as w
          where not w.published
          order by w.updated_at desc, w.id desc
          limit ${LIST}
        `)}
      ),
      'recentWorks', ${list(sql`
        select ${workJson} as item
        from works as w
        order by w.updated_at desc, w.id desc
        limit ${LIST}
      `)},
      'recentCollections', ${list(sql`
        select ${collectionJson} as item
        from collections as c
        order by c.updated_at desc, c.id desc
        limit 4
      `)}
    )::text as dashboard
  `);
  const [row] = rowsOf<{ dashboard: string }>(result);
  if (row === undefined) throw new Error('dashboard query returned no row');
  const raw = jsonValue(row.dashboard) as Dashboard;
  const withIso = <T extends { readonly updatedAt: string }>(items: readonly T[]): T[] =>
    items.map((item) => ({ ...item, updatedAt: iso(item.updatedAt) }));
  return {
    ...raw,
    attention: {
      batches: withIso(raw.attention.batches),
      unpublishedCollections: withIso(raw.attention.unpublishedCollections),
      unpublishedWorks: withIso(raw.attention.unpublishedWorks),
    },
    recentWorks: withIso(raw.recentWorks),
    recentCollections: withIso(raw.recentCollections),
  };
}
