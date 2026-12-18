import type { ModsRecord } from '@cdl/domain';
import { sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import type { WorkBehavior, WorkType } from './schema.js';
import { jsonValue, publicCollectionsJson, type SearchCollection } from './search.js';

/**
 * Reads behind the IIIF Presentation 3 routes of the Public API (build plan §6.6; ADR 0022).
 * Visibility is the Public API's (ADR 0021): only published, public works and collections, and
 * anything else reads as missing. A work's canvases come from its access file sets (role `A`)
 * that ingest finished, in rank order: an image with its pyramid and known dimensions, each
 * finished page of a PDF or multi-page TIFF, or a video or audio file's finished stream (S16); works without one
 * have no manifest and are left out of IIIF collections. Thumbnails come from file sets with an
 * image of their own (`hasOwnImage`), so a work of audio alone has none.
 */

/** An image the IIIF image service can serve: a file set id with its pixel size. */
export interface IiifImage {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

/** What a canvas shows: an image file set, one page of a PDF or multi-page TIFF, or a stream (S16). */
export type IiifCanvasKind = 'image' | 'page' | 'video' | 'audio';

/** A canvas of an image: its image (`id`, the IIIF image id) and the file set it belongs to. */
export interface IiifImageCanvasSource extends IiifImage {
  readonly kind: 'image' | 'page';
  /** The image's file set: `id` itself for an image, the paged file set for a page. */
  readonly fileSetId: string;
  readonly label: string | null;
}

/** A finished PDF access file's download copy (S16d): its media-bucket key and a label. */
export interface IiifRenderingSource {
  readonly fileSetId: string;
  /** The key in the media bucket, served at the same path (`/media/...`, ADR 0032). */
  readonly key: string;
  /** The file set's label, else its accession number. */
  readonly label: string;
}

/** A caption track of a stream: its language and its key in the media bucket. */
export interface IiifCaptionSource {
  readonly language: string;
  readonly key: string;
}

/**
 * A canvas of a video or audio file (S16c, ADR 0035): its HLS stream, the stream's running
 * time and (video) frame size, its caption tracks, and the poster (the file set's own image).
 */
export interface IiifAvCanvasSource {
  readonly kind: 'video' | 'audio';
  /** The file set. */
  readonly id: string;
  readonly fileSetId: string;
  readonly label: string | null;
  /** The top rendition's size (else the poster's); null for audio. */
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number;
  /** The main playlist's key in the media bucket, served at the same path (`/media/*`). */
  readonly stream: string;
  /** By language. */
  readonly captions: IiifCaptionSource[];
  /** A video's poster frame (its IIIF image is the file set's); null for audio. */
  readonly poster: IiifImage | null;
}

export type IiifCanvasSource = IiifImageCanvasSource | IiifAvCanvasSource;

export interface IiifManifestSource {
  readonly id: string;
  readonly accessionNumber: string;
  readonly title: string | null;
  readonly workType: WorkType;
  readonly behavior: WorkBehavior | null;
  readonly yearStart: number | null;
  readonly yearEnd: number | null;
  readonly mods: ModsRecord;
  readonly updatedAt: string;
  /**
   * The manifest's thumbnail: the representative file set's image, else the first one; null
   * when no file set has an image (audio alone).
   */
  readonly thumbnail: IiifImage | null;
  readonly collections: SearchCollection[];
  /** In rank order; never empty. */
  readonly canvases: IiifCanvasSource[];
  /** Download copies of the work's PDFs, in rank order (empty for other works). */
  readonly renderings: IiifRenderingSource[];
  /** Labels of the coded terms the record uses: MARC relator code → label. */
  readonly relatorLabels: Readonly<Record<string, string>>;
  /** Rights statement and license URI (http) → label. */
  readonly rightsLabels: Readonly<Record<string, string>>;
}

export interface IiifCollectionSource {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly updatedAt: string;
  /** The representative work's thumbnail image, when that work is public and has one. */
  readonly thumbnail: IiifImage | null;
}

/** A public member work that has a manifest. */
export interface IiifCollectionMember {
  readonly id: string;
  readonly title: string | null;
  readonly position: number;
  /** Null when the work has no image (audio alone). */
  readonly thumbnail: IiifImage | null;
}

/** Keyset position in a collection's member list (position, then work id). */
export interface MemberPosition {
  readonly position: number;
  readonly id: string;
}

/** Members per Data API round trip: far below the 1 MiB response limit. */
export const MAX_IIIF_MEMBER_PAGE = 1000;

/**
 * File sets `f` of `work` (a SQL expression) with an image of their own, whatever their media
 * kind: an image, and from S16 a video's poster or a PDF's cover. They give every thumbnail, and
 * the image service id is `f.id`.
 */
export const hasOwnImage = (work: SQL) => sql`
  f.work_id = ${work} and f.role = 'A' and f.status = 'complete' and f.pyramid_key is not null
  and f.width > 0 and f.height > 0
`;

/**
 * The canvases of `work` in order (rank, page, id) as `kind`, `id` (the image, or the file set
 * of a stream), `file_set_id`, `label`, `width`, `height` and, for streams, `duration_ms`,
 * `stream` (the playlist key), `captions` and `poster`: image file sets with their own image (a
 * null media kind is an image, ingested before finalize recorded kinds), every finished page of
 * a PDF or of a multi-page TIFF (an image file set with a page count, S16h; its own image is
 * only its cover), and every video or audio file with a finished stream of known running time.
 */
export const canvasSources = (work: SQL) => sql`
  select 'image' as kind, f.id, f.id as file_set_id, f.label, f.width, f.height,
    f.rank, 0 as seq, null::integer as duration_ms, null::text as stream,
    null::json as captions, null::json as poster
  from file_sets as f
  where ${hasOwnImage(work)} and coalesce(f.media_kind, 'image') = 'image'
    and f.page_count is null
  union all
  select 'page', p.id, f.id, p.label, p.width, p.height, f.rank, p.seq, null, null, null, null
  from file_sets as f
  join file_set_derivatives as p on p.file_set_id = f.id and p.kind = 'page'
  where f.work_id = ${work} and f.role = 'A' and f.status = 'complete'
    and (f.media_kind = 'pdf' or (f.media_kind = 'image' and f.page_count is not null))
    and p.status = 'complete' and p.width > 0 and p.height > 0
  union all
  select f.media_kind, f.id, f.id, f.label,
    case when f.media_kind = 'video' then coalesce(h.width, f.width) end,
    case when f.media_kind = 'video' then coalesce(h.height, f.height) end,
    f.rank, 0, coalesce(h.duration_ms, f.duration_ms), h.key,
    (
      select coalesce(json_agg(json_build_object('language', c.language, 'key', c.key)
        order by c.language), '[]'::json)
      from file_set_derivatives as c
      where c.file_set_id = f.id and c.kind = 'captions' and c.status = 'complete'
        and c.language is not null
    ),
    case when f.media_kind = 'video' and f.pyramid_key is not null and f.width > 0
      and f.height > 0 then json_build_object('id', f.id, 'width', f.width, 'height', f.height)
    end
  from file_sets as f
  join file_set_derivatives as h on h.file_set_id = f.id and h.kind = 'hls'
  where f.work_id = ${work} and f.role = 'A' and f.status = 'complete'
    and f.media_kind in ('video', 'audio') and h.status = 'complete'
    and coalesce(h.duration_ms, f.duration_ms) > 0
`;

/** The work's thumbnail image: its representative file set if it has one, else the first. */
const thumbnailJson = (work: SQL, representative: SQL) => sql`(
  select json_build_object('id', f.id, 'width', f.width, 'height', f.height)
  from file_sets as f
  where ${hasOwnImage(work)}
  order by (f.id = ${representative}) is true desc, f.rank, f.id
  limit 1
)`;

/** Timestamps come back as JSON text in the session time zone; normalize to ISO 8601 UTC. */
function iso(value: string): string {
  return new Date(value).toISOString();
}

export async function getIiifManifestSource(
  db: Executor,
  id: string,
): Promise<IiifManifestSource | undefined> {
  const result = await db.execute(sql`
    select json_build_object(
      'id', d.work_id,
      'accessionNumber', d.doc ->> 'accessionNumber',
      'title', d.doc ->> 'title',
      'workType', d.doc ->> 'workType',
      'behavior', d.doc ->> 'behavior',
      'yearStart', d.year_start,
      'yearEnd', d.year_end,
      'mods', d.doc -> 'mods',
      'updatedAt', d.doc ->> 'updatedAt',
      'thumbnail', ${thumbnailJson(sql`d.work_id`, sql`w.representative_file_set_id`)},
      'collections', ${publicCollectionsJson(sql`d.facet_collections`)},
      'canvases', (
        select coalesce(json_agg(case when c.stream is null then json_build_object(
          'kind', c.kind, 'id', c.id, 'fileSetId', c.file_set_id, 'label', c.label,
          'width', c.width, 'height', c.height
        ) else json_build_object(
          'kind', c.kind, 'id', c.id, 'fileSetId', c.file_set_id, 'label', c.label,
          'width', c.width, 'height', c.height, 'durationMs', c.duration_ms,
          'stream', c.stream, 'captions', c.captions, 'poster', c.poster
        ) end order by c.rank, c.file_set_id, c.seq), '[]'::json)
        from (${canvasSources(sql`d.work_id`)}) as c
      ),
      'renderings', (
        select coalesce(json_agg(json_build_object(
          'fileSetId', f.id, 'key', r.key, 'label', coalesce(f.label, f.accession_number)
        ) order by f.rank, f.id), '[]'::json)
        from file_sets as f
        join file_set_derivatives as r
          on r.file_set_id = f.id and r.kind = 'download' and r.status = 'complete'
        where f.work_id = d.work_id and f.role = 'A' and f.status = 'complete'
      ),
      'relatorLabels', (
        select coalesce(json_object_agg(t.code, t.label), '{}'::json)
        from coded_terms as t
        where t.scheme = 'marc_relator' and t.code in (
          select jsonb_array_elements_text(n -> 'role')
          from jsonb_array_elements(coalesce(w.mods -> 'name', '[]'::jsonb)) as n
          where jsonb_typeof(n -> 'role') = 'array'
        )
      ),
      'rightsLabels', (
        select coalesce(json_object_agg(t.id, t.label), '{}'::json)
        from coded_terms as t
        where t.scheme in ('rights_statement', 'license') and t.id in (
          -- Stored with the publishers' http URIs; records may use https.
          select regexp_replace(a ->> 'uri', '^https:', 'http:')
          from jsonb_array_elements(coalesce(w.mods -> 'accessCondition', '[]'::jsonb)) as a
        )
      )
    )::text as source
    from work_documents as d
    join works as w on w.id = d.work_id
    where d.work_id = ${id}::uuid and d.is_public
  `);
  const [row] = rowsOf<{ source: string }>(result);
  if (row === undefined) return undefined;
  const source = jsonValue(row.source) as IiifManifestSource;
  if (source.canvases.length === 0) return undefined;
  return { ...source, updatedAt: iso(source.updatedAt) };
}

export async function getIiifCollectionSource(
  db: Executor,
  id: string,
): Promise<IiifCollectionSource | undefined> {
  const result = await db.execute(sql`
    select json_build_object(
      'id', c.id,
      'title', c.title,
      'description', c.description,
      'updatedAt', c.updated_at,
      'thumbnail', (
        select ${thumbnailJson(sql`w.id`, sql`w.representative_file_set_id`)}
        from works as w
        join work_documents as d on d.work_id = w.id and d.is_public
        where w.id = c.representative_work_id
      )
    )::text as source
    from collections as c
    where c.id = ${id}::uuid and c.published and c.visibility = 'public'
  `);
  const [row] = rowsOf<{ source: string }>(result);
  if (row === undefined) return undefined;
  const source = jsonValue(row.source) as IiifCollectionSource;
  return { ...source, updatedAt: iso(source.updatedAt) };
}

/**
 * One page of a collection's public member works that have a manifest, in collection order,
 * after `after`.
 */
export async function listIiifCollectionMembers(
  db: Executor,
  collectionId: string,
  options: { readonly after?: MemberPosition | undefined; readonly limit: number },
): Promise<{ readonly items: IiifCollectionMember[]; readonly hasMore: boolean }> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_IIIF_MEMBER_PAGE);
  const after = options.after;
  const result = await db.execute(sql`
    select coalesce(json_agg(json_build_object(
      'id', m.work_id, 'title', m.title, 'position', m.position, 'thumbnail', m.thumbnail
    ) order by m.position, m.work_id), '[]'::json)::text as members
    from (
      select cw.work_id, cw.position, d.doc ->> 'title' as title,
        ${thumbnailJson(sql`cw.work_id`, sql`w.representative_file_set_id`)} as thumbnail
      from collection_works as cw
      join work_documents as d on d.work_id = cw.work_id and d.is_public
      join works as w on w.id = cw.work_id
      where cw.collection_id = ${collectionId}::uuid
        and ${after ? sql`(cw.position, cw.work_id) > (${after.position}, ${after.id}::uuid)` : sql`true`}
        and exists (${canvasSources(sql`cw.work_id`)})
      order by cw.position, cw.work_id
      limit ${limit + 1}
    ) as m
  `);
  const [row] = rowsOf<{ members: string }>(result);
  const members = (row === undefined ? [] : jsonValue(row.members)) as IiifCollectionMember[];
  return { items: members.slice(0, limit), hasMore: members.length > limit };
}
