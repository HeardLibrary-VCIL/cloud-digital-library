/**
 * Names shared by the outbox consumers and the CDK app (S11a, S14a; ADRs 0039, 0040). The infra
 * code imports these so the variables a function reads are the ones its stack sets.
 */

/** `Source` of every event the relay puts on the stage bus `cdl-<stage>`. */
export const EVENT_SOURCE = 'cdl.db';

export const EVENTS_ENV = {
  /** The relay's function name, for nudges (Admin API, ingest, metadata jobs). */
  relayFunction: 'CDL_OUTBOX_RELAY_FUNCTION',
  /** The stage event bus the relay publishes to. */
  eventBus: 'CDL_EVENT_BUS',
  /** The stage name, as the dimension of the relay's backlog metrics. */
  stage: 'CDL_STAGE',
  /** The IIIF image function, whose Function URL the embedder reads images from. */
  iiifFunction: 'CDL_IIIF_FUNCTION',
  /**
   * The Public API's image matching (S14b): the model key of the image rows its searches embed
   * queries for (`nova-mme-3072`); unset, search is keyword only.
   */
  contentSearch: 'CDL_CONTENT_SEARCH',
  /** The model key the content embedder writes image rows for (`nova-mme-3072`). */
  embeddingModel: 'CDL_EMBEDDING_MODEL',
  /**
   * The model key the content embedder writes transcript window rows for (`nova-mme-1024`);
   * unset, it leaves `transcript-updated` events alone.
   */
  transcriptEmbeddingModel: 'CDL_TRANSCRIPT_EMBEDDING_MODEL',
  /** The content embedder's own queue, where it leaves the rest of a long transcript (S2). */
  embedderQueue: 'CDL_EMBEDDER_QUEUE_URL',
  /** The collection cascade's own queue, where it leaves the rest of a long cascade (S11b). */
  cascadeQueue: 'CDL_CASCADE_QUEUE_URL',
  /** The stage's CloudFront distribution, whose cached Public API answers are invalidated. */
  distribution: 'CDL_DISTRIBUTION_ID',
} as const;

/**
 * The collection fields a member's search document shows (S11b, ADR 0042): an `updated` event
 * whose `fields` name one of them, or a `deleted`, starts the collection cascade.
 */
export const CASCADE_FIELDS = ['published', 'slug', 'title', 'visibility'] as const;

/**
 * How long the browse-facets refresher's queue gathers changes before a refresh (ADR 0046): its
 * event source's batching window.
 */
export const BROWSE_FACETS_WINDOW_SECONDS = 20;

/** Where CloudFront serves the Public API, its IIIF Presentation API included (`/api/v1/*`). */
export const PUBLIC_API_BASE_PATH = '/api/v1';

/**
 * Amazon Nova Multimodal Embeddings at the sizes the image rows use, by row key: the key names
 * its rows in `content_embeddings`, its HNSW index and its search function. 1,024-d came first
 * (migrations 0011-0013); 3,072-d, the model's largest, from migration 0014.
 */
export const NOVA_MME_MODELS = {
  'nova-mme-1024': { dimension: 1024 },
  'nova-mme-3072': { dimension: 3072 },
} as const;

export type NovaMmeKey = keyof typeof NOVA_MME_MODELS;

/**
 * The content embedding model (project lead, 2026-10-27: Nova MME; 2026-10-28: at its largest size,
 * "let's go ahead and update that"): 3,072 dimensions, which matched 18 of 18 known answers on
 * demo against 17 at 1,024 and scored queries without an answer lower (ADR 0041).
 */
export const NOVA_MME = {
  modelId: 'amazon.nova-2-multimodal-embeddings-v1:0',
  key: 'nova-mme-3072',
  dimension: 3072,
} as const;

/**
 * Transcript windows' text vectors (S2): Nova MME at 1,024-d, `GENERIC_INDEX` (project lead,
 * 2026-11-20: "okay lets do the 1024 then for text to save space"). Images stay at 3,072-d.
 */
export const TRANSCRIPT_NOVA_MME = {
  modelId: NOVA_MME.modelId,
  key: 'nova-mme-1024',
  dimension: 1024,
} as const;

/** Variables of the TranscribeFileSet workflow's functions (S2). */
export const TRANSCRIBE_ENV = {
  /** Where masters are: Transcribe reads the file from there. */
  mastersBucket: 'CDL_MASTERS_BUCKET',
  /** Where Transcribe writes its JSON and VTT (`transcripts/<pairtree>/`). */
  transcriptsBucket: 'CDL_DERIVATIVES_BUCKET',
  /** The stage's prefix `cdl-<stage>`, which every Transcribe job name starts with. */
  jobPrefix: 'CDL_TRANSCRIBE_JOB_PREFIX',
  /** The language Transcribe is asked for (a Transcribe locale). */
  language: 'CDL_TRANSCRIBE_LANGUAGE',
} as const;

/** The stage default language of transcripts (language identification comes later, L4). */
export const TRANSCRIBE_DEFAULT_LANGUAGE = 'en-US';

/** The Nova MME rows `key` names (an environment variable's value), or undefined. */
export function novaMmeModel(
  key: string | undefined,
): { readonly key: NovaMmeKey; readonly dimension: number } | undefined {
  if (key === undefined || !Object.hasOwn(NOVA_MME_MODELS, key)) return undefined;
  const known = key as NovaMmeKey;
  return { key: known, dimension: NOVA_MME_MODELS[known].dimension };
}

/** The square the embedder's images are confined to, in pixels (recipe `img-v1`). */
const EMBEDDING_IMAGE_BOX = 1024;

/** A file set's pixel size, when ingest recorded it. */
export interface ImageSize {
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * The IIIF Image API request the embedder sends for a file set (recipe `img-v1`): the image
 * confined to 1,024 × 1,024 px, never upscaled, which is what `!1024,1024` means in IIIF 3.
 * iiif-processor 8 refuses `!1024,1024` (400, "requires upscaling") when either side is under
 * 1,024 px, a 3000 × 750 panorama too, so with the file set's size the request names the long
 * side (`1024,` or `,1024`), or `max` for an image that fits; `!1024,1024` only without a size.
 */
export function embeddingImagePath(fileSetId: string, size?: ImageSize): string {
  return `/iiif/3/${fileSetId}/full/${embeddingImageSize(size)}/0/default.jpg`;
}

function embeddingImageSize(size: ImageSize | undefined): string {
  const box = EMBEDDING_IMAGE_BOX;
  const width = size?.width ?? null;
  const height = size?.height ?? null;
  if (width === null || height === null) return `!${box},${box}`;
  if (width <= box && height <= box) return 'max';
  return width >= height ? `${box},` : `,${box}`;
}

/** CloudWatch namespace and metric names of the relay's backlog report. */
export const OUTBOX_METRICS = {
  namespace: 'cdl',
  pending: 'OutboxPendingEvents',
  oldestPendingAge: 'OutboxOldestPendingAgeSeconds',
  exhausted: 'OutboxExhaustedEvents',
} as const;
