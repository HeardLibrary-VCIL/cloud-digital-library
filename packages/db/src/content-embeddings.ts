import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import { jsonValue } from './search.js';

/**
 * The content-embedding repository (S14a, ADR 0040). Images are embedded once per file set and
 * model: the input is the IIIF `!1024,1024` JPEG of the file set's pyramid (recipe `img-v1`), so
 * what decides whether a vector is current is the master's SHA-256. Every write is guarded by
 * that digest: a vector computed from a master that was replaced meanwhile is never stored.
 */

/** The image recipe: the IIIF `full/!1024,1024/0/default.jpg` derivative of the pyramid. */
export const IMAGE_RECIPE = 'img-v1';

/** Why an image was not embedded; stored on its row so it is not retried until it changes. */
export interface EmbeddingError {
  readonly code: string;
  readonly message: string;
}

/**
 * What an image vector is computed from: recipe, model and the master's digest. The same value
 * is computed in SQL (`imageHashSql`) for the backfill's staleness check.
 */
export function imageContentHash(model: string, sha256: string): string {
  return createHash('sha256').update(`${IMAGE_RECIPE}|${model}|${sha256}`).digest('hex');
}

const imageHashSql = (model: string, sha256: ReturnType<typeof sql>) =>
  sql`encode(sha256(convert_to(${`${IMAGE_RECIPE}|${model}|`} || ${sha256}, 'UTF8')), 'hex')`;

/** A file set as the embedder sees it, with its current image vector for `model`, if any. */
export interface ImageEmbeddingSource {
  readonly fileSetId: string;
  readonly workId: string;
  readonly sha256: string | null;
  /** Pixel size of the master (and its pyramid), when ingest recorded it. */
  readonly width: number | null;
  readonly height: number | null;
  /** Ingest finished, it is an access image with a pyramid and a digest: it can be embedded. */
  readonly embeddable: boolean;
  /** `content_hash` of its stored row (a vector or a recorded refusal), if it has one. */
  readonly storedHash: string | null;
  /** The stored row records a refusal rather than a vector. */
  readonly storedRefused: boolean;
}

interface SourceRow {
  file_set_id: string;
  work_id: string;
  sha256: string | null;
  width: number | null;
  height: number | null;
  embeddable: boolean;
  stored_hash: string | null;
  stored_refused: boolean;
}

/** Only these are embedded: complete access images with a pyramid to render from. */
const EMBEDDABLE = sql`f.status = 'complete' and f.role = 'A' and f.media_kind = 'image'
  and f.pyramid_key is not null and f.sha256 is not null`;

/** The file sets among `fileSetIds` that exist, in id order (ids travel as JSON). */
export async function imageEmbeddingSources(
  db: Executor,
  fileSetIds: readonly string[],
  model: string,
): Promise<ImageEmbeddingSource[]> {
  if (fileSetIds.length === 0) return [];
  const rows = rowsOf<SourceRow>(
    await db.execute(sql`
      select f.id as file_set_id, f.work_id, f.sha256, f.width, f.height,
        (${EMBEDDABLE}) as embeddable,
        e.content_hash as stored_hash, coalesce(e.error is not null, false) as stored_refused
      from file_sets as f
      left join content_embeddings as e
        on e.file_set_id = f.id and e.kind = 'image' and e.page is null and e.seq = 0
          and e.model = ${model}
      where f.id in (select jsonb_array_elements_text(${JSON.stringify(fileSetIds)}::jsonb)::uuid)
      order by f.id`),
  );
  return rows.map((row) => ({
    fileSetId: row.file_set_id,
    workId: row.work_id,
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    embeddable: row.embeddable,
    storedHash: row.stored_hash,
    storedRefused: row.stored_refused,
  }));
}

/**
 * True when the source needs a (new) vector for `model`. A current refusal counts as done
 * unless `retryRefused` (the backfill's `--retry-refused`, after the cause was fixed).
 */
export function needsImageEmbedding(
  source: ImageEmbeddingSource,
  model: string,
  options: { readonly retryRefused?: boolean } = {},
): boolean {
  if (!source.embeddable || source.sha256 === null) return false;
  if (source.storedHash !== imageContentHash(model, source.sha256)) return true;
  return source.storedRefused && options.retryRefused === true;
}

/** The text form pgvector parses: `[x,y,…]`, at the precision a halfvec keeps. */
export function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.map((x) => Number(x.toPrecision(6))).join(',')}]`;
}

export interface ImageEmbeddingWrite {
  readonly fileSetId: string;
  /** The master digest the vector (or refusal) was computed from: the write's guard. */
  readonly sha256: string;
  readonly model: string;
  /** A vector, or the reason the model or the image service refused the input. */
  readonly outcome: { readonly embedding: readonly number[] } | { readonly error: EmbeddingError };
}

/**
 * Stores one image's vector (or refusal), replacing the previous one for that model. Writes
 * nothing, and returns false, when the file set is gone or its master changed since `sha256`
 * was read: that change's own `file-set-added` event embeds the new master.
 */
export async function upsertImageEmbedding(
  db: Executor,
  write: ImageEmbeddingWrite,
): Promise<boolean> {
  const embedding = 'embedding' in write.outcome ? vectorLiteral(write.outcome.embedding) : null;
  const error = 'error' in write.outcome ? JSON.stringify(write.outcome.error) : null;
  const rows = rowsOf<{ id: number }>(
    await db.execute(sql`
      insert into content_embeddings as e
        (work_id, file_set_id, page, seq, kind, model, recipe, content_hash, embedding, error)
      select f.work_id, f.id, null, 0, 'image', ${write.model}, ${IMAGE_RECIPE},
        ${imageContentHash(write.model, write.sha256)}, ${embedding}::halfvec, ${error}::jsonb
      from file_sets as f
      where f.id = ${write.fileSetId}::uuid and f.sha256 = ${write.sha256}
      -- The image rows' unique index (0020: rows without a chunk).
      on conflict (file_set_id, page, seq, kind, model) where chunk_id is null do update set
        work_id = excluded.work_id,
        recipe = excluded.recipe,
        content_hash = excluded.content_hash,
        embedding = excluded.embedding,
        error = excluded.error,
        updated_at = now()
      returning e.id`),
  );
  return rows.length > 0;
}

/**
 * Embeddable file sets after `after` (id order) without a current row for `model`: the
 * backfill's pages. A recorded refusal counts as current unless `retryRefused`.
 */
export async function listImagesToEmbed(
  db: Executor,
  options: {
    readonly model: string;
    readonly limit: number;
    readonly after?: string | undefined;
    readonly retryRefused?: boolean;
  },
): Promise<string[]> {
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`
      select f.id from file_sets as f
      where ${EMBEDDABLE}
        ${options.after !== undefined ? sql`and f.id > ${options.after}::uuid` : sql``}
        and not exists (
          select 1 from content_embeddings as e
          where e.file_set_id = f.id and e.kind = 'image' and e.page is null and e.seq = 0
            and e.model = ${options.model}
            and e.content_hash = ${imageHashSql(options.model, sql`f.sha256`)}
            ${options.retryRefused === true ? sql`and e.embedding is not null` : sql``}
        )
      order by f.id
      limit ${options.limit}`),
  );
  return rows.map((row) => row.id);
}

/** A public image near a query vector. */
export interface NearImage {
  readonly workId: string;
  readonly fileSetId: string;
  /** Cosine distance (0 identical, 2 opposite). */
  readonly distance: number;
}

/**
 * The `k` public images nearest to `query` (a Nova MME 1,024-d vector), nearest first, through
 * the migration's `nearest_public_images` (HNSW with iterative scans; ADR 0040).
 */
export async function nearestPublicImages(
  db: Executor,
  query: readonly number[],
  k: number,
): Promise<NearImage[]> {
  const rows = rowsOf<{ work_id: string; file_set_id: string; distance: number }>(
    await db.execute(
      sql`select * from nearest_public_images(${vectorLiteral(query)}::halfvec(1024), ${k})`,
    ),
  );
  return rows.map((row) => ({
    workId: row.work_id,
    fileSetId: row.file_set_id,
    distance: row.distance,
  }));
}

/** Image vectors and refusals per model: for the backfill's report. */
export async function imageEmbeddingCounts(
  db: Executor,
  model: string,
): Promise<{ readonly embedded: number; readonly refused: number; readonly missing: number }> {
  const [row] = rowsOf<{ counts: unknown }>(
    await db.execute(sql`
      select json_build_object(
        'embedded', (select count(*) from content_embeddings
          where kind = 'image' and model = ${model} and embedding is not null),
        'refused', (select count(*) from content_embeddings
          where kind = 'image' and model = ${model} and embedding is null),
        'missing', (select count(*) from file_sets as f where ${EMBEDDABLE} and not exists (
          select 1 from content_embeddings as e where e.file_set_id = f.id and e.kind = 'image'
            and e.page is null and e.seq = 0 and e.model = ${model}))
      )::text as counts`),
  );
  const counts = jsonValue(row?.counts) as { embedded: number; refused: number; missing: number };
  return { embedded: counts.embedded, refused: counts.refused, missing: counts.missing };
}
