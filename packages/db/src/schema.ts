import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type { BatchProcessingOptions, IngestIssue, IngestRowData } from './batches.js';
import type { ExportSelection } from './exports.js';
import type { PageWord } from './page-texts.js';

/**
 * The CDL schema (build plan §6.5). `drizzle-kit generate` turns changes here into the SQL
 * migrations in `../migrations`; a test fails if the two drift apart. Conventions (ADR 0017):
 * - ids are UUIDv7 from the SQL function `uuid_generate_v7()` (migration 0000), so they sort by
 *   creation time and any writer (SQL, Data API, PGlite) gets the same default;
 * - closed vocabularies are `text` + `CHECK`, not enum types, so adding a value is one
 *   transactional `ALTER TABLE` in a forward-only migration;
 * - every table that the API edits carries `version` for optimistic concurrency (If-Match).
 */

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/**
 * pgvector's half-precision vector (2 bytes per dimension), without a fixed dimension so one
 * column holds every model's vectors; each HNSW index casts to its model's dimension (ADR 0040).
 * Written as the text form `[0.1,0.2,…]`.
 */
const halfvec = customType<{ data: string }>({ dataType: () => 'halfvec' });

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

const audit = {
  ...timestamps,
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
};

const idColumn = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuid_generate_v7()`);

/** SQL list for a CHECK constraint, e.g. `'a', 'b'`. Values are code constants, never input. */
function sqlList(values: readonly string[]) {
  return sql.raw(values.map((value) => `'${value.replaceAll("'", "''")}'`).join(', '));
}

export const VISIBILITIES = ['public', 'institution', 'private'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const WORK_TYPES = ['image', 'audio', 'video', 'document'] as const;
export type WorkType = (typeof WORK_TYPES)[number];

/** IIIF Presentation 3 `behavior` values that apply to a work's canvases. */
export const WORK_BEHAVIORS = ['individuals', 'paged', 'continuous'] as const;
export type WorkBehavior = (typeof WORK_BEHAVIORS)[number];

/** A = access (shown to users), P = preservation (kept, not shown). */
export const FILE_SET_ROLES = ['A', 'P'] as const;
export type FileSetRole = (typeof FILE_SET_ROLES)[number];

export const FILE_SET_STATUSES = ['pending', 'processing', 'complete', 'failed'] as const;
export type FileSetStatus = (typeof FILE_SET_STATUSES)[number];

/**
 * What a file set holds, from its media type (S16, ADR 0032): finalize records it, and it picks
 * the derivatives an access file gets and the canvases it becomes.
 */
export const MEDIA_KINDS = ['image', 'video', 'audio', 'pdf', 'other'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/**
 * Steps of the ProcessFileSet workflow (plan §6.1), in order. An access file runs those of its
 * media kind: images `pyramid`; video and audio `probe`, `transcode` and (video) `poster`; PDFs
 * `pages` and `text` (S16).
 */
export const FILE_SET_STEP_NAMES = [
  'mime',
  'digest',
  'exif',
  'master',
  'pyramid',
  'probe',
  'transcode',
  'poster',
  'pages',
  'text',
  'finalize',
] as const;
export type FileSetStepName = (typeof FILE_SET_STEP_NAMES)[number];

export const STEP_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'skipped'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/**
 * Derivatives of a file set beyond its own pyramid (S16): the pages of a PDF (each its own IIIF
 * image), a video's or audio file's HLS stream, its caption tracks and a PDF's download copy.
 */
export const DERIVATIVE_KINDS = ['page', 'hls', 'captions', 'download'] as const;
export type DerivativeKind = (typeof DERIVATIVE_KINDS)[number];

export const DERIVATIVE_STATUSES = ['pending', 'complete', 'failed'] as const;
export type DerivativeStatus = (typeof DERIVATIVE_STATUSES)[number];

/**
 * Where a PDF page's text came from (S16e, ADR 0036): the PDF's own text layer (born-digital or
 * an earlier OCR), or Amazon Textract's `DetectDocumentText` on the rendered page.
 */
export const TEXT_ENGINES = ['pdf:text-layer', 'textract:DetectDocumentText'] as const;
export type TextEngine = (typeof TEXT_ENGINES)[number];

export const BATCH_STATUSES = [
  'created',
  'validating',
  'invalid',
  'valid',
  'approved',
  'running',
  'completed',
  'completed_with_errors',
  'failed',
] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

export const ROW_STATUSES = [
  'pending',
  'valid',
  'invalid',
  'processing',
  'completed',
  'failed',
] as const;
export type RowStatus = (typeof ROW_STATUSES)[number];

export const collections = pgTable(
  'collections',
  {
    id: idColumn(),
    slug: text('slug').notNull().unique(),
    title: text('title').notNull(),
    description: text('description'),
    published: boolean('published').notNull().default(false),
    visibility: text('visibility').$type<Visibility>().notNull().default('private'),
    featured: boolean('featured').notNull().default(false),
    representativeWorkId: uuid('representative_work_id'),
    version: integer('version').notNull().default(1),
    ...audit,
  },
  (t) => [
    check('collections_visibility_check', sql`${t.visibility} in (${sqlList(VISIBILITIES)})`),
    check('collections_slug_check', sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    foreignKey({
      name: 'collections_representative_work_id_fk',
      columns: [t.representativeWorkId],
      foreignColumns: [works.id],
    }).onDelete('set null'),
  ],
);

export const works = pgTable(
  'works',
  {
    id: idColumn(),
    accessionNumber: text('accession_number').notNull().unique(),
    workType: text('work_type').$type<WorkType>().notNull().default('image'),
    behavior: text('behavior').$type<WorkBehavior>(),
    /** The work's descriptive metadata in the CU MODS profile (S2), as JSON. */
    mods: jsonb('mods').$type<Record<string, unknown>>().notNull().default({}),
    profileVersion: text('profile_version').notNull(),
    published: boolean('published').notNull().default(false),
    visibility: text('visibility').$type<Visibility>().notNull().default('private'),
    representativeFileSetId: uuid('representative_file_set_id'),
    /** S3 key of the original MODS XML, when the work was imported from one. */
    sourceModsKey: text('source_mods_key'),
    /**
     * Inclusive year range of the record's EDTF dates (null = open or unknown), derived from
     * `mods` by the repository on every write so `rebuild_work_document` needs no EDTF parser.
     */
    yearStart: integer('year_start'),
    yearEnd: integer('year_end'),
    version: integer('version').notNull().default(1),
    ...audit,
  },
  (t) => [
    check('works_work_type_check', sql`${t.workType} in (${sqlList(WORK_TYPES)})`),
    check('works_behavior_check', sql`${t.behavior} in (${sqlList(WORK_BEHAVIORS)})`),
    check('works_visibility_check', sql`${t.visibility} in (${sqlList(VISIBILITIES)})`),
    check('works_year_range_check', sql`${t.yearStart} <= ${t.yearEnd}`),
    // Browse by "recently added" without a query reads this backwards (ADR 0046).
    index('works_created_at_idx').on(t.createdAt, t.id),
    foreignKey({
      name: 'works_representative_file_set_id_fk',
      columns: [t.representativeFileSetId],
      foreignColumns: [fileSets.id],
    }).onDelete('set null'),
  ],
);

export const collectionWorks = pgTable(
  'collection_works',
  {
    collectionId: uuid('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    workId: uuid('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.collectionId, t.workId] }),
    index('collection_works_work_id_idx').on(t.workId),
    index('collection_works_position_idx').on(t.collectionId, t.position),
  ],
);

export const fileSets = pgTable(
  'file_sets',
  {
    id: idColumn(),
    workId: uuid('work_id')
      .notNull()
      .references((): AnyPgColumn => works.id, { onDelete: 'cascade' }),
    role: text('role').$type<FileSetRole>().notNull(),
    rank: integer('rank').notNull(),
    accessionNumber: text('accession_number').notNull().unique(),
    label: text('label'),
    mime: text('mime'),
    size: bigint('size', { mode: 'number' }),
    /** Full-object digests, lowercase hex (plan §4: S3's multipart SHA-256 is composite). */
    sha256: text('sha256'),
    md5: text('md5'),
    masterKey: text('master_key'),
    /** The file set's own image (any media kind): the image, a video's poster, a PDF's cover. */
    pyramidKey: text('pyramid_key'),
    width: integer('width'),
    height: integer('height'),
    exif: jsonb('exif').$type<Record<string, unknown>>(),
    /** Set by finalize from the media type (null before S16 and while processing). */
    mediaKind: text('media_kind').$type<MediaKind>(),
    /** Length of a video or audio file, in milliseconds. */
    durationMs: integer('duration_ms'),
    /** Pages of a PDF. */
    pageCount: integer('page_count'),
    /** What probing a video or audio file found (container, codecs, frame rate, channels). */
    media: jsonb('media').$type<Record<string, unknown>>(),
    status: text('status').$type<FileSetStatus>().notNull().default('pending'),
    ...timestamps,
  },
  (t) => [
    check('file_sets_role_check', sql`${t.role} in (${sqlList(FILE_SET_ROLES)})`),
    check('file_sets_media_kind_check', sql`${t.mediaKind} in (${sqlList(MEDIA_KINDS)})`),
    check('file_sets_duration_ms_check', sql`${t.durationMs} > 0`),
    check('file_sets_page_count_check', sql`${t.pageCount} > 0`),
    check('file_sets_status_check', sql`${t.status} in (${sqlList(FILE_SET_STATUSES)})`),
    check('file_sets_sha256_check', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check('file_sets_md5_check', sql`${t.md5} ~ '^[0-9a-f]{32}$'`),
    check('file_sets_size_check', sql`${t.size} >= 0`),
    index('file_sets_work_id_role_rank_idx').on(t.workId, t.role, t.rank),
  ],
);

/** Per-step processing state of a file set (Meadow's action_states, ADR 0026 there). */
export const fileSetSteps = pgTable(
  'file_set_steps',
  {
    fileSetId: uuid('file_set_id')
      .notNull()
      .references(() => fileSets.id, { onDelete: 'cascade' }),
    step: text('step').$type<FileSetStepName>().notNull(),
    status: text('status').$type<StepStatus>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    output: jsonb('output').$type<Record<string, unknown>>(),
    error: jsonb('error').$type<Record<string, unknown>>(),
    updatedAt: timestamps.updatedAt,
  },
  (t) => [
    primaryKey({ columns: [t.fileSetId, t.step] }),
    check('file_set_steps_step_check', sql`${t.step} in (${sqlList(FILE_SET_STEP_NAMES)})`),
    check('file_set_steps_status_check', sql`${t.status} in (${sqlList(STEP_STATUSES)})`),
  ],
);

/**
 * A file set's derivatives besides its own pyramid (S16, ADR 0032), one row per page, stream,
 * caption language or download copy. A page's id is its IIIF image id (`pyramids/<pt(id)>.tif`
 * in the derivatives bucket); the other kinds' keys are in the media bucket. Rows are upserted
 * on (file set, kind, seq, language), so a retried step writes the same row again.
 */
export const fileSetDerivatives = pgTable(
  'file_set_derivatives',
  {
    id: idColumn(),
    fileSetId: uuid('file_set_id')
      .notNull()
      .references(() => fileSets.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DerivativeKind>().notNull(),
    /** Page number (from 1) of a page; 0 for the kinds a file set has one of. */
    seq: integer('seq').notNull().default(0),
    /** BCP 47 language of a caption track. */
    language: text('language'),
    /** S3 key: the derivatives bucket for pages, the media bucket for the other kinds. */
    key: text('key').notNull(),
    mime: text('mime'),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    size: bigint('size', { mode: 'number' }),
    label: text('label'),
    status: text('status').$type<DerivativeStatus>().notNull().default('pending'),
    attributes: jsonb('attributes').$type<Record<string, unknown>>(),
    ...timestamps,
  },
  (t) => [
    check('file_set_derivatives_kind_check', sql`${t.kind} in (${sqlList(DERIVATIVE_KINDS)})`),
    check(
      'file_set_derivatives_status_check',
      sql`${t.status} in (${sqlList(DERIVATIVE_STATUSES)})`,
    ),
    check('file_set_derivatives_seq_check', sql`${t.seq} >= 0`),
    unique('file_set_derivatives_unique')
      .on(t.fileSetId, t.kind, t.seq, t.language)
      .nullsNotDistinct(),
  ],
);

/**
 * The text of a PDF page (S16e, ADR 0036), one row per page derivative: the words in reading
 * order with their boxes in the page canvas's pixels (the page image's own size), so IIIF Content
 * Search hits and page-text chunks (S14c) need no conversion. The row goes with its page.
 */
export const pageTexts = pgTable(
  'page_texts',
  {
    pageId: uuid('page_id')
      .primaryKey()
      .references(() => fileSetDerivatives.id, { onDelete: 'cascade' }),
    fileSetId: uuid('file_set_id')
      .notNull()
      .references(() => fileSets.id, { onDelete: 'cascade' }),
    /** Page number, from 1 (the page derivative's `seq`). */
    page: integer('page').notNull(),
    engine: text('engine').$type<TextEngine>().notNull(),
    /** The page's text in reading order, one line per line of the page. */
    text: text('text').notNull(),
    /** `[x, y, w, h, word, confidence]` per word, in reading order, in canvas pixels. */
    words: jsonb('words').$type<PageWord[]>().notNull(),
    /** Mean word confidence (0-100) of OCR; null for a text layer. */
    confidence: real('confidence'),
    /** The raw engine response in the derivatives bucket (`text/<pairtree>/p0001.json`), if kept. */
    rawKey: text('raw_key'),
    ...timestamps,
  },
  (t) => [
    check('page_texts_engine_check', sql`${t.engine} in (${sqlList(TEXT_ENGINES)})`),
    check('page_texts_page_check', sql`${t.page} >= 1`),
    unique('page_texts_file_set_page_unique').on(t.fileSetId, t.page),
  ],
);

/** Where a transcript came from: Amazon Transcribe, a caption file of the batch, or staff. */
export const TRANSCRIPT_SOURCES = ['transcribe', 'sidecar', 'staff'] as const;
export type TranscriptSource = (typeof TRANSCRIPT_SOURCES)[number];

/** A transcript's state: `no-speech` when the media held (almost) no recognised words. */
export const TRANSCRIPT_STATUSES = ['pending', 'complete', 'no-speech', 'failed'] as const;
export type TranscriptStatus = (typeof TRANSCRIPT_STATUSES)[number];

/** One recognised word of a transcript: `[startMs, endMs, word, confidence]`, confidence 0-1. */
export type TranscriptWord = readonly [number, number, string, number];

/**
 * The transcript of a video or audio file set in one language from one source: what the
 * transcription workflow records. `media_sha256` is the master it was made from, so a replayed event
 * or backfill finds it current; `recipe` names how it was made (`transcribe-v1`). Its windows
 * are `content_chunks`. Rows go with their file set and work.
 */
export const mediaTranscripts = pgTable(
  'media_transcripts',
  {
    id: idColumn(),
    workId: uuid('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    fileSetId: uuid('file_set_id')
      .notNull()
      .references(() => fileSets.id, { onDelete: 'cascade' }),
    /** BCP 47, e.g. `en-US` (Transcribe's locale) or `en`. */
    language: text('language').notNull(),
    source: text('source').$type<TranscriptSource>().notNull(),
    status: text('status').$type<TranscriptStatus>().notNull().default('pending'),
    mediaSha256: text('media_sha256').notNull(),
    /** Bumped by a staff edit or a re-run. */
    version: integer('version').notNull().default(1),
    recipe: text('recipe').notNull(),
    /** The Transcribe job: `cdl-<stage>-<file set>-<sha8>-<recipe>-<attempt>` (no titles). */
    jobName: text('job_name'),
    /** Transcribe's JSON in the derivatives bucket. */
    rawKey: text('raw_key'),
    /** Mean word confidence, 0-1. */
    confidence: real('confidence'),
    error: jsonb('error').$type<{ code: string; message: string }>(),
    /** Who asked for it: the batch's approver, or the user of a backfill. */
    requestedBy: text('requested_by'),
    ...timestamps,
  },
  (t) => [
    check('media_transcripts_source_check', sql`${t.source} in (${sqlList(TRANSCRIPT_SOURCES)})`),
    check('media_transcripts_status_check', sql`${t.status} in (${sqlList(TRANSCRIPT_STATUSES)})`),
    check('media_transcripts_media_sha256_check', sql`${t.mediaSha256} ~ '^[0-9a-f]{64}$'`),
    check('media_transcripts_version_check', sql`${t.version} >= 1`),
    unique('media_transcripts_file_set_language_source_unique').on(
      t.fileSetId,
      t.language,
      t.source,
    ),
    index('media_transcripts_work_id_idx').on(t.workId),
  ],
);

/**
 * What search quotes and embeds of a work's text: a transcript's windows now
 * (sentence-aligned ~60 s, recipe `av-60s-v1`, with each word's time so a keyword hit opens at
 * the word), a PDF page's text later (S14c, `page` set, no transcript). `search` is the window's
 * text as `work_documents` analyses text (`text_tsvector`, 0008); `content_hash` is
 * `sha256(recipe | text)`.
 */
export const contentChunks = pgTable(
  'content_chunks',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    workId: uuid('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    fileSetId: uuid('file_set_id')
      .notNull()
      .references(() => fileSets.id, { onDelete: 'cascade' }),
    transcriptId: uuid('transcript_id').references(() => mediaTranscripts.id, {
      onDelete: 'cascade',
    }),
    /** Page number (from 1) of page text; null for a transcript window. */
    page: integer('page'),
    /** A transcript window's time range, in milliseconds; null for page text. */
    startMs: integer('start_ms'),
    endMs: integer('end_ms'),
    /** Order within the transcript (or page), from 0. */
    seq: integer('seq').notNull(),
    recipe: text('recipe').notNull(),
    text: text('text').notNull(),
    /** The window's words with their times (`TranscriptWord`); empty for page text. */
    words: jsonb('words').$type<TranscriptWord[]>().notNull().default([]),
    contentHash: text('content_hash').notNull(),
    search: tsvector('search')
      .notNull()
      .generatedAlwaysAs(sql`text_tsvector(text)`),
    ...timestamps,
  },
  (t) => [
    check('content_chunks_page_check', sql`${t.page} >= 1`),
    check('content_chunks_seq_check', sql`${t.seq} >= 0`),
    check(
      'content_chunks_time_check',
      sql`(${t.transcriptId} is null) = (${t.startMs} is null) and (${t.startMs} is null) = (${t.endMs} is null) and (${t.endMs} is null or ${t.endMs} > ${t.startMs})`,
    ),
    unique('content_chunks_unique')
      .on(t.fileSetId, t.transcriptId, t.page, t.recipe, t.seq)
      .nullsNotDistinct(),
    index('content_chunks_search_idx').using('gin', t.search),
    index('content_chunks_work_id_idx').on(t.workId),
  ],
);

export const CONTENT_EMBEDDING_KINDS = ['image', 'page-text', 'transcript'] as const;
export type ContentEmbeddingKind = (typeof CONTENT_EMBEDDING_KINDS)[number];

/**
 * Embeddings of a work's content (S14a, ADR 0040): one row per image (and later per page-text
 * chunk) and model. Metadata is not embedded; it is searched as text. `content_hash` is what the
 * vector was computed from (for an image: recipe, model and the master's SHA-256), so a replayed
 * event or an unchanged backfill never calls the model again. A row whose input the model refused
 * keeps `embedding` null and says why in `error`. Rows go with their file set and work.
 */
export const contentEmbeddings = pgTable(
  'content_embeddings',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    workId: uuid('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    fileSetId: uuid('file_set_id')
      .notNull()
      .references(() => fileSets.id, { onDelete: 'cascade' }),
    /** Page number (from 1) for page images and page text; null for a file set's own image. */
    page: integer('page'),
    /** Chunk within a page (page text); 0 otherwise. */
    seq: integer('seq').notNull().default(0),
    /**
     * The chunk a text vector was computed from (a transcript window), for its quote and time;
     * null for images. Its vectors go with it.
     */
    chunkId: bigint('chunk_id', { mode: 'number' }).references(() => contentChunks.id, {
      onDelete: 'cascade',
    }),
    kind: text('kind').$type<ContentEmbeddingKind>().notNull(),
    /** Model and dimension, e.g. `nova-mme-1024`. */
    model: text('model').notNull(),
    /** How the input was prepared, e.g. `img-v1` (the IIIF `!1024,1024` JPEG). */
    recipe: text('recipe').notNull(),
    contentHash: text('content_hash').notNull(),
    embedding: halfvec('embedding'),
    error: jsonb('error').$type<{ code: string; message: string }>(),
    ...timestamps,
  },
  (t) => [
    check('content_embeddings_kind_check', sql`${t.kind} in (${sqlList(CONTENT_EMBEDDING_KINDS)})`),
    check('content_embeddings_page_check', sql`${t.page} >= 1`),
    check('content_embeddings_seq_check', sql`${t.seq} >= 0`),
    check(
      'content_embeddings_outcome_check',
      sql`(${t.embedding} is null) <> (${t.error} is null)`,
    ),
    check(
      'content_embeddings_chunk_check',
      sql`${t.kind} <> 'transcript' or ${t.chunkId} is not null`,
    ),
    // Hand-written in migration 0020 (drizzle cannot declare a NULLS NOT DISTINCT partial unique
    // index): rows without a chunk are unique by (file_set_id, page, seq, kind, model), rows with
    // one by (chunk_id, model), so two transcripts of one file never collide on `seq`.
    index('content_embeddings_work_id_idx').on(t.workId),
  ],
);

/**
 * The public read model: one denormalized document per work, rebuilt in the same transaction
 * as every write (plan §6.5); S6 tuned its weights, facets and text analysis (ADR 0021).
 */
export const workDocuments = pgTable(
  'work_documents',
  {
    workId: uuid('work_id')
      .primaryKey()
      .references(() => works.id, { onDelete: 'cascade' }),
    doc: jsonb('doc').$type<Record<string, unknown>>().notNull(),
    search: tsvector('search')
      .notNull()
      .default(sql`''::tsvector`),
    /**
     * Term facets (ADR 0054): each value's grouping key (`facet_key`: case-folded, whitespace
     * trimmed and collapsed, a trailing period dropped), sorted; `facet_*_labels` holds, at the
     * same positions, the record's spelling of each (its first). Subjects are every subject but
     * the geographic ones, which are `facet_places`.
     */
    facetSubjects: text('facet_subjects')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetSubjectLabels: text('facet_subject_labels')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetPlaces: text('facet_places')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetPlaceLabels: text('facet_place_labels')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetNames: text('facet_names')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetNameLabels: text('facet_name_labels')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetGenres: text('facet_genres')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetGenreLabels: text('facet_genre_labels')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The record's resource types as the Type facet groups them (`type_group`: Image, Audio, …). */
    facetTypes: text('facet_types')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetLanguages: text('facet_languages')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    facetCollections: text('facet_collections')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    yearStart: integer('year_start'),
    yearEnd: integer('year_end'),
    isPublic: boolean('is_public').notNull().default(false),
    /** Browse order: the primary title without its non-sorting article, unaccented, lowercase. */
    titleSort: text('title_sort').notNull().default(''),
    /**
     * The analyzer `search` was built with (`SEARCH_DOCUMENT_VERSION`): a migration that changes
     * it leaves older documents to be rebuilt in chunks (`rebuildStaleDocuments`, ADR 0051).
     */
    searchVersion: integer('search_version').notNull().default(0),
    updatedAt: timestamps.updatedAt,
  },
  (t) => [
    check('work_documents_year_range_check', sql`${t.yearStart} <= ${t.yearEnd}`),
    index('work_documents_title_sort_idx')
      .on(t.titleSort, t.workId)
      .where(sql`${t.isPublic}`),
    index('work_documents_search_idx').using('gin', t.search),
    index('work_documents_facet_subjects_idx').using('gin', t.facetSubjects),
    index('work_documents_facet_places_idx').using('gin', t.facetPlaces),
    index('work_documents_facet_types_idx').using('gin', t.facetTypes),
    index('work_documents_facet_names_idx').using('gin', t.facetNames),
    index('work_documents_facet_genres_idx').using('gin', t.facetGenres),
    index('work_documents_facet_languages_idx').using('gin', t.facetLanguages),
    index('work_documents_facet_collections_idx').using('gin', t.facetCollections),
    index('work_documents_year_idx').on(t.yearStart, t.yearEnd),
    index('work_documents_public_idx')
      .on(t.workId)
      .where(sql`${t.isPublic}`),
    // Browse by date without a query: the date sorts' keys (`sortColumns` in search.ts), as
    // written there, then title and id (ADR 0046).
    index('work_documents_date_sort_idx')
      .on(sql`coalesce(${t.yearStart}, ${t.yearEnd}, 2147483647)`, t.titleSort, t.workId)
      .where(sql`${t.isPublic}`),
    index('work_documents_date_desc_sort_idx')
      .on(sql`coalesce(-${t.yearEnd}, -${t.yearStart}, 2147483647)`, t.titleSort, t.workId)
      .where(sql`${t.isPublic}`),
  ],
);

/**
 * Browse facets (ADR 0046): the totals and facet counts of searches without a query, over all
 * public works (scope `''`) and over each collection that public documents list (scope: the
 * collection id), computed by `refreshBrowseFacets` after writes the outbox announces. A scope
 * without a row here is counted live.
 */
export const browseFacets = pgTable('browse_facets', {
  scope: text('scope').primaryKey(),
  /** When the refresh that wrote this scope started: it counts what had committed by then. */
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull(),
});

/**
 * One count of a browse scope: `facet` is `total` (value `''`), a term facet (its top
 * `MAX_FACET_LIMIT` values), `collection` (every collection id, named and filtered at read time)
 * or `year` (every decade, as its number: `189` for the 1890s, `-365` for 3650-3641 BCE).
 */
export const browseFacetCounts = pgTable(
  'browse_facet_counts',
  {
    scope: text('scope').notNull(),
    facet: text('facet').notNull(),
    value: text('value').notNull(),
    /** A term facet value's most common spelling (`value` is its key); null for the others. */
    label: text('label'),
    count: integer('count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.facet, t.value] })],
);

/**
 * What a suggestion names: a facet value (`value` is its filter) or a title. `place` came with
 * Facets v2 (ADR 0054): geographic subjects are places, filtered by `f.place`.
 */
export const SUGGESTION_KINDS = [
  'collection',
  'subject',
  'place',
  'name',
  'genre',
  'title',
] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

/**
 * Suggestions while typing (S4 of the search layer, ADR 0053): the headings of public works, as
 * `refreshSearchSuggestions` last found them in the public documents. `value` is the facet
 * filter (a subject, place, name or genre in its most common spelling, a collection id) or, for a title, the
 * title itself. Only headings of public works are ever written, and `suggestHeadings` checks
 * each against the current documents and collections before showing it, so a stale row never
 * names a work or collection that has since been made private.
 */
export const searchSuggestions = pgTable(
  'search_suggestions',
  {
    kind: text('kind').$type<SuggestionKind>().notNull(),
    value: text('value').notNull(),
    label: text('label').notNull(),
    /** Public works with this heading when the refresh ran. */
    works: integer('works').notNull(),
    /** A title's works (at most `MAX_TITLE_WORKS`, by id), for the check at read time. */
    workIds: uuid('work_ids').array(),
    /** The label's words, unstemmed, as the prefix query of what was typed reads them. */
    words: tsvector('words')
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('cdl_simple'::regconfig, cdl_normalize(label))`),
    /** When the refresh that last added or changed this row started (ADR 0055). */
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.value] }),
    check('search_suggestions_kind_check', sql`${t.kind} in (${sqlList(SUGGESTION_KINDS)})`),
    index('search_suggestions_words_idx').using('gin', t.words),
  ],
);

/** One snapshot per work version: the record history. */
export const workRevisions = pgTable(
  'work_revisions',
  {
    workId: uuid('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** The full work row as it was after this version was written. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamps.createdAt,
    createdBy: text('created_by'),
  },
  (t) => [primaryKey({ columns: [t.workId, t.version] })],
);

export const ingestBatches = pgTable(
  'ingest_batches',
  {
    id: idColumn(),
    /** Client-supplied `Idempotency-Key` of `POST /batches`. */
    idempotencyKey: text('idempotency_key').unique(),
    status: text('status').$type<BatchStatus>().notNull().default('created'),
    label: text('label'),
    /** S3 key of the uploaded sheet and of the Distributed Map result report. */
    sheetKey: text('sheet_key'),
    reportKey: text('report_key'),
    rowCount: integer('row_count').notNull().default(0),
    okCount: integer('ok_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    /** Step Functions execution ARN of the IngestBatch run. */
    sfnArn: text('sfn_arn'),
    /** Problems with the batch as a whole (missing or unreadable sheet, bad headers). */
    issues: jsonb('issues').$type<IngestIssue[]>().notNull().default([]),
    validatedAt: timestamp('validated_at', { withTimezone: true }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedBy: text('approved_by'),
    /**
     * Set at approval (ADR 0044): when a work's last file set is finalized, publish the work
     * and/or add it to this collection, in the finalize step's transaction.
     */
    publishOnCompletion: boolean('publish_on_completion').notNull().default(false),
    collectionId: uuid('collection_id').references((): AnyPgColumn => collections.id, {
      onDelete: 'set null',
    }),
    /**
     * Set at approval: how the batch's files are processed (`BatchProcessingOptions`, every key
     * resolved; `{}` before approval). The steps that apply an option read it here.
     */
    processing: jsonb('processing').$type<Partial<BatchProcessingOptions>>().notNull().default({}),
    version: integer('version').notNull().default(1),
    ...audit,
  },
  (t) => [
    check('ingest_batches_status_check', sql`${t.status} in (${sqlList(BATCH_STATUSES)})`),
    check('ingest_batches_processing_check', sql`jsonb_typeof(${t.processing}) = 'object'`),
    index('ingest_batches_created_at_idx').on(t.createdAt),
  ],
);

export const ingestRows = pgTable(
  'ingest_rows',
  {
    batchId: uuid('batch_id')
      .notNull()
      .references(() => ingestBatches.id, { onDelete: 'cascade' }),
    /** Spreadsheet row number, as catalogers see it: the header is row 1, data starts at 2. */
    rowNumber: integer('row_number').notNull(),
    status: text('status').$type<RowStatus>().notNull().default('pending'),
    data: jsonb('data').$type<IngestRowData>().notNull(),
    errors: jsonb('errors').$type<IngestIssue[]>().notNull().default([]),
    workId: uuid('work_id').references(() => works.id, { onDelete: 'set null' }),
    fileSetId: uuid('file_set_id').references(() => fileSets.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.rowNumber] }),
    check('ingest_rows_status_check', sql`${t.status} in (${sqlList(ROW_STATUSES)})`),
    check('ingest_rows_row_number_check', sql`${t.rowNumber} >= 2`),
    index('ingest_rows_batch_id_status_idx').on(t.batchId, t.status),
  ],
);

/**
 * Transactional outbox (plan §4, §6.4): written in the same transaction as the change, relayed
 * to EventBridge by `FOR UPDATE SKIP LOCKED` claims.
 */
export const outbox = pgTable(
  'outbox',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    aggregate: text('aggregate').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    aggregateVersion: integer('aggregate_version'),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamps.createdAt,
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => [
    index('outbox_pending_idx')
      .on(t.id)
      .where(sql`${t.doneAt} is null`),
  ],
);

export const EXPORT_FORMATS = ['csv', 'mods'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_STATUSES = ['queued', 'running', 'completed', 'failed'] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];

/**
 * Metadata exports (build plan §6.6 `POST /exports`, slice S9; ADR 0027): a CSV sheet or a zip
 * of MODS XML documents of the works a selection matches, written by the metadata-jobs function
 * to the artifacts bucket.
 */
export const metadataExports = pgTable(
  'exports',
  {
    id: idColumn(),
    format: text('format').$type<ExportFormat>().notNull(),
    status: text('status').$type<ExportStatus>().notNull().default('queued'),
    /** Which works: keywords, a collection, explicit ids (all absent: every work). */
    selection: jsonb('selection').$type<ExportSelection>().notNull().default({}),
    /** Works the selection matched when the job started, and how many are written so far. */
    workCount: integer('work_count').notNull().default(0),
    processedCount: integer('processed_count').notNull().default(0),
    /** S3 key of the finished file in the artifacts bucket, and its size in bytes. */
    resultKey: text('result_key'),
    resultSize: bigint('result_size', { mode: 'number' }),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...audit,
  },
  (t) => [
    check('exports_format_check', sql`${t.format} in (${sqlList(EXPORT_FORMATS)})`),
    check('exports_status_check', sql`${t.status} in (${sqlList(EXPORT_STATUSES)})`),
  ],
);

export const IMPORT_STATUSES = [
  'created',
  'validating',
  'invalid',
  'applying',
  'completed',
  'completed_with_errors',
  'failed',
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export const IMPORT_ROW_STATUSES = ['valid', 'unchanged', 'invalid', 'updated', 'failed'] as const;
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];

/**
 * CSV metadata re-imports (`POST /metadata-imports`, slice S9; ADR 0027): an edited export
 * sheet that updates the MODS records of existing works, each a work write with a revision.
 */
export const metadataImports = pgTable(
  'metadata_imports',
  {
    id: idColumn(),
    status: text('status').$type<ImportStatus>().notNull().default('created'),
    label: text('label'),
    rowCount: integer('row_count').notNull().default(0),
    updatedCount: integer('updated_count').notNull().default(0),
    unchangedCount: integer('unchanged_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    /** Problems with the sheet as a whole (missing, unreadable, bad columns). */
    issues: jsonb('issues').$type<IngestIssue[]>().notNull().default([]),
    startedAt: timestamp('started_at', { withTimezone: true }),
    /** Who started the import: the actor of the work writes it makes. */
    startedBy: text('started_by'),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    ...audit,
  },
  (t) => [
    check('metadata_imports_status_check', sql`${t.status} in (${sqlList(IMPORT_STATUSES)})`),
  ],
);

export const metadataImportRows = pgTable(
  'metadata_import_rows',
  {
    importId: uuid('import_id')
      .notNull()
      .references(() => metadataImports.id, { onDelete: 'cascade' }),
    /** Spreadsheet row number: the header is row 1. */
    rowNumber: integer('row_number').notNull(),
    status: text('status').$type<ImportRowStatus>().notNull(),
    /** The work the row names (null when its id is missing or unknown). */
    workId: uuid('work_id').references(() => works.id, { onDelete: 'set null' }),
    accessionNumber: text('accession_number'),
    /** The version the sheet was exported at, and the version the import wrote. */
    expectedVersion: integer('expected_version'),
    newVersion: integer('new_version'),
    errors: jsonb('errors').$type<IngestIssue[]>().notNull().default([]),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.importId, t.rowNumber] }),
    check(
      'metadata_import_rows_status_check',
      sql`${t.status} in (${sqlList(IMPORT_ROW_STATUSES)})`,
    ),
    check('metadata_import_rows_row_number_check', sql`${t.rowNumber} >= 2`),
    index('metadata_import_rows_import_id_status_idx').on(t.importId, t.status),
  ],
);

export const CODED_TERM_SCHEMES = ['rights_statement', 'license', 'marc_relator'] as const;
export type CodedTermScheme = (typeof CODED_TERM_SCHEMES)[number];

/**
 * Controlled vocabularies (rights statements, licenses, MARC relators), regenerated from their
 * authoritative sources by `scripts/generate-coded-terms.ts` and loaded by the migrator.
 */
export const codedTerms = pgTable(
  'coded_terms',
  {
    scheme: text('scheme').$type<CodedTermScheme>().notNull(),
    /** The term's URI as published by its source. */
    id: text('id').notNull(),
    /** Short code from the source (e.g. `aut`, `InC`, `by-nc`). */
    code: text('code').notNull(),
    label: text('label').notNull(),
    description: text('description'),
    position: integer('position').notNull(),
    /** Set when a term disappears from the source; kept because records may still use it. */
    deprecated: boolean('deprecated').notNull().default(false),
    updatedAt: timestamps.updatedAt,
  },
  (t) => [
    primaryKey({ columns: [t.scheme, t.id] }),
    check('coded_terms_scheme_check', sql`${t.scheme} in (${sqlList(CODED_TERM_SCHEMES)})`),
    index('coded_terms_scheme_position_idx').on(t.scheme, t.position),
  ],
);
