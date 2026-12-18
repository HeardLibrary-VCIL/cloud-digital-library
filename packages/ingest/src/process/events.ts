import { FILE_SET_ROLES, WORK_TYPES } from '@cdl/db';
import { z } from 'zod';
import { MediaFacts } from './av/probe.js';

/**
 * The payloads the IngestBatch workflow passes to its functions (ADR 0025). Each ProcessFileSet
 * execution starts from one item of the batch's manifest; every step adds its result under
 * `results.<step>`, so finalize sees them all. The schemas are strict about what a step reads
 * and ignore the rest of the state.
 */

export const ProcessingItemSchema = z.object({
  batchId: z.uuid(),
  row: z.int().min(2),
  workId: z.uuid(),
  fileSetId: z.uuid(),
  role: z.enum(FILE_SET_ROLES),
  workType: z.enum(WORK_TYPES),
  key: z.string().min(1),
  etag: z.string().min(1),
  size: z.int().min(0),
  mime: z.string().min(1),
  actor: z.string().min(1),
  /** The caption upload of a video or audio access file (S16b). */
  captions: z
    .object({ key: z.string().min(1), etag: z.string().min(1), language: z.string().min(1) })
    .optional(),
});

export const MimeResult = z.object({ mime: z.string() });
export const DigestResult = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  md5: z.string().regex(/^[0-9a-f]{32}$/),
  size: z.int().min(0),
});
export const ExifResult = z.object({ exif: z.record(z.string(), z.unknown()).nullable() });
export const MasterResult = z.object({ key: z.string(), versionId: z.string().nullable() });
export const PyramidResult = z.object({
  key: z.string(),
  width: z.int().min(1),
  height: z.int().min(1),
  pages: z.int().min(1),
});

/** The probe step (S16b): the master's media facts and the MediaConvert job to submit. */
export const ProbeResult = z.object({
  media: MediaFacts,
  settings: z.record(z.string(), z.unknown()),
  userMetadata: z.record(z.string(), z.string()),
});
/** What the state machine's `.sync` MediaConvert task keeps of the finished job. */
export const TranscodeResult = z.object({
  jobId: z.string(),
  outputGroups: z
    .array(
      z.object({
        OutputDetails: z
          .array(
            z.object({
              DurationInMs: z.number().optional(),
              VideoDetails: z
                .object({ WidthInPx: z.number().optional(), HeightInPx: z.number().optional() })
                .optional(),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});
/** The collect step: the published stream and caption tracks, and the frames for the poster. */
export const CollectResult = z.object({
  hls: z.object({
    key: z.string(),
    width: z.int().nullable(),
    height: z.int().nullable(),
    durationMs: z.int().min(1),
  }),
  captions: z.array(z.object({ language: z.string(), key: z.string() })),
  /** Frame captures of a video, in time order (`atMs` from the start). */
  frames: z.array(z.object({ key: z.string(), atMs: z.int().min(0) })),
});

/**
 * The split step of a PDF (S16d, ADR 0034) or a TIFF (S16h, ADR 0037): pages, where their item
 * list is, the download copy. A TIFF of one page has no items and keeps its pyramid step.
 */
export const PagesResult = z.object({
  pageCount: z.int().min(1),
  /** Pages with a text layer (born-digital text; S16e reads it instead of OCR). */
  textPages: z.int().min(0),
  /** The page items (the RenderPages map's ItemReader) and where its results go. */
  bucket: z.string(),
  itemsKey: z.string(),
  resultsPrefix: z.string(),
  /** A PDF's download copy (a TIFF's pages have none). */
  download: z.object({ key: z.string(), size: z.int().min(0) }).optional(),
});

/** One item of the RenderPages map: a page of a PDF or multi-page TIFF file set to render. */
export const PageItem = z.object({
  batchId: z.uuid(),
  fileSetId: z.uuid(),
  pageId: z.uuid(),
  /** From 1. */
  seq: z.int().min(1),
  master: MasterResult,
  /** The page's directory in a multi-page TIFF (sharp's `page`); absent for a PDF page. */
  directory: z.int().min(0).optional(),
});

export type MimeResult = z.infer<typeof MimeResult>;
export type DigestResult = z.infer<typeof DigestResult>;
export type ExifResult = z.infer<typeof ExifResult>;
export type MasterResult = z.infer<typeof MasterResult>;
export type PyramidResult = z.infer<typeof PyramidResult>;
export type ProbeResult = z.infer<typeof ProbeResult>;
export type TranscodeResult = z.infer<typeof TranscodeResult>;
export type CollectResult = z.infer<typeof CollectResult>;
export type PagesResult = z.infer<typeof PagesResult>;
export type PageItem = z.infer<typeof PageItem>;

/** The state of a ProcessFileSet execution as the step functions see it. */
export const StepEvent = ProcessingItemSchema.extend({
  results: z
    .object({
      mime: MimeResult.optional(),
      digest: DigestResult.optional(),
      exif: ExifResult.optional(),
      master: MasterResult.optional(),
      pyramid: PyramidResult.optional(),
      probe: ProbeResult.optional(),
      transcode: TranscodeResult.optional(),
      collect: CollectResult.optional(),
      pages: PagesResult.optional(),
    })
    .default({}),
});
export type StepEvent = z.infer<typeof StepEvent>;

/** What the Catch adds at `$.error` before mark-failed. */
export const CaughtErrorSchema = z.object({
  Error: z.string().optional(),
  Cause: z.string().optional(),
});

/** The finalize function's two actions; `state` is the whole ProcessFileSet state. */
export const FinalizeEvent = z.discriminatedUnion('action', [
  z.object({ action: z.literal('finalize'), state: StepEvent }),
  z.object({
    action: z.literal('mark-failed'),
    state: StepEvent.extend({ error: CaughtErrorSchema.default({}) }),
  }),
]);
export type FinalizeEvent = z.infer<typeof FinalizeEvent>;

export const BatchEvent = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start'), batchId: z.uuid(), executionArn: z.string().min(1) }),
  z.object({
    action: z.literal('finish'),
    batchId: z.uuid(),
    /** The Distributed Map's ResultWriterDetails, when the map ran. */
    report: z.object({ Bucket: z.string(), Key: z.string() }).nullish(),
    /** The workflow's own failure (Catch on start or the map). */
    error: CaughtErrorSchema.nullish(),
  }),
]);
export type BatchEvent = z.infer<typeof BatchEvent>;

/** What the start action returns to the workflow. */
export interface StartResult {
  /** False when the batch was already processed: the workflow then ends without the map. */
  readonly process: boolean;
  /** Where the item manifest (ItemReader) is and where the map's results go (ResultWriter). */
  readonly bucket: string;
  readonly itemsKey: string;
  readonly resultsPrefix: string;
  readonly items: number;
}
