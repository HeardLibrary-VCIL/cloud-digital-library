import {
  approveBatch,
  createBatch,
  getBatch,
  listBatchRows,
  startValidation,
  type Database,
  type IngestBatch,
  type ProcessingItem,
  type WorkType,
} from '@cdl/db';
import type { ProbeResult } from '@aws-sdk/client-mediaconvert';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { batchFileKey, batchSheetKey } from '../src/layout.js';
import { isAvWorkType } from '../src/media.js';
import { handleCollect, handleProbe } from '../src/process/av-handler.js';
import type { MediaProber } from '../src/process/av/prober.js';
import { PERMANENT_ERROR, PermanentError } from '../src/process/errors.js';
import { handleExif } from '../src/process/exif-handler.js';
import {
  handleBatch,
  handleDigest,
  handleFinalize,
  handleMaster,
  handleMime,
} from '../src/process/handlers.js';
import { handleCover } from '../src/process/pdf/cover.js';
import { handlePage } from '../src/process/pdf/page.js';
import { handleSplit } from '../src/process/pdf/split.js';
import type { TextDetector } from '../src/process/pdf/text.js';
import { handlePyramid } from '../src/process/pyramid-handler.js';
import { handleTiffSplit } from '../src/process/tiff/split.js';
import { memoryObjectStore, type MemoryObject, type ObjectStore } from '../src/process/objects.js';
import type {
  MimeResult,
  ProbeResult as ProbeStepResult,
  PageItem,
  PagesResult,
  StartResult,
  TranscodeResult,
} from '../src/process/events.js';
import { memoryBatchStorage } from '../src/storage.js';
import { validateBatch } from '../src/validate.js';

/**
 * Runs batches through the processing functions in the order the IngestBatch state machine
 * calls them (ADR 0025), against PGlite and in-memory buckets, so the step tests exercise the
 * real handlers, payloads and database writes without AWS.
 */

export const BUCKETS = {
  ingest: 'cdl-dev-x-ingest-123456789012',
  masters: 'cdl-dev-x-masters-123456789012',
  derivatives: 'cdl-dev-x-derivatives-123456789012',
  artifacts: 'cdl-dev-x-artifacts-123456789012',
  media: 'cdl-dev-x-media-123456789012',
} as const;

/** A recorded response of the demo account (test/fixtures/recorded). */
function recorded(name: string): unknown {
  return JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'recorded', name), 'utf8'));
}

/** A recorded Probe result (`probe-tiny-mp4.json`, `probe-tiny-wav.json`). */
export function recordedProbe(name: string): ProbeResult {
  const [result] = (recorded(name) as { ProbeResults: ProbeResult[] }).ProbeResults;
  if (result === undefined) throw new Error(`${name} has no probe result`);
  return result;
}

/**
 * Answers DetectDocumentText with the recorded response `name` for every page image
 * (`textract-scanned-page.json`: the scanned page of `scannedPdf`; `textract-photo-page.json`:
 * the photograph of `threePagePdf`, no text), and counts the calls.
 */
export function recordedDetector(name: string): TextDetector & { calls: number } {
  const response = recorded(name) as Awaited<ReturnType<TextDetector['detect']>>;
  const detector = {
    calls: 0,
    detect() {
      detector.calls += 1;
      return Promise.resolve({ ...response, $metadata: {} });
    },
  };
  return detector;
}

const PROBES: Readonly<Record<number, string>> = {
  // By the size of the fixture the master was copied from.
  132719: 'probe-tiny-mp4.json',
  48078: 'probe-tiny-wav.json',
};

/**
 * Answers Probe as MediaConvert did for the fixtures (`tiny.mp4`, `tiny.wav`), and as it does for
 * anything else it cannot read.
 */
export function recordedProber(h: Pick<Harness, 'objects'>): MediaProber {
  return {
    probe(url) {
      const object = h.objects.get(url.replace(/^s3:\/\//, ''));
      const name = object !== undefined ? PROBES[object.body.byteLength] : undefined;
      if (name === undefined) {
        return Promise.reject(
          new PermanentError(
            'media-unreadable',
            'The input file was recognized but appears to be malformed or corrupt.',
          ),
        );
      }
      return Promise.resolve(recordedProbe(name));
    },
  };
}

/** A solid JPEG frame capture of brightness `level` (0-255). */
async function frame(level: number): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({
      create: { width: 64, height: 36, channels: 3, background: { r: level, g: level, b: level } },
    })
      .jpeg()
      .toBuffer(),
  );
}

/**
 * What a MediaConvert job does with `settings`: writes the main playlist, and for video black,
 * then grey frame captures; and what its `.sync` task returns (the recorded job's output).
 */
export async function simulateJob(
  h: Pick<Harness, 'objects'>,
  settings: ProbeStepResult['settings'],
): Promise<TranscodeResult> {
  const groups = settings['OutputGroups'] as {
    OutputGroupSettings: {
      HlsGroupSettings?: { Destination: string };
      FileGroupSettings?: { Destination: string };
    };
  }[];
  const put = (url: string, body: Uint8Array) =>
    h.objects.set(url.replace(/^s3:\/\//, ''), { body, etag: '"job"' });
  let video = false;
  for (const group of groups) {
    const hls = group.OutputGroupSettings.HlsGroupSettings?.Destination;
    if (hls !== undefined) put(`${hls}.m3u8`, new TextEncoder().encode('#EXTM3U\n'));
    const frames = group.OutputGroupSettings.FileGroupSettings?.Destination;
    if (frames !== undefined) {
      video = true;
      for (const [i, level] of [0, 5, 128, 200, 220].entries()) {
        put(`${frames}.${String(i).padStart(7, '0')}.jpg`, await frame(level));
      }
    }
  }
  const { Job: job } = recorded(
    video ? 'mediaconvert-job-tiny-mp4.json' : 'mediaconvert-job-tiny-wav.json',
  ) as { Job: { Id: string; OutputGroupDetails: TranscodeResult['outputGroups'] } };
  return { jobId: job.Id, outputGroups: job.OutputGroupDetails };
}

export const actor = { username: 'curator' };

export interface Harness {
  readonly db: Database;
  readonly objects: Map<string, MemoryObject>;
  readonly store: ObjectStore;
  readonly tmpDir: string;
  /** Pixel limit of the pyramid step. */
  maxInputPixels: number;
  /** Work types validation accepts (images only unless set). */
  ingestibleWorkTypes?: readonly WorkType[];
  /** MediaConvert's Probe (`recordedProber` unless replaced). */
  prober: MediaProber;
  /** A failed MediaConvert job: what the `.sync` task's Catch puts at `$.error`. */
  failJob?: { Error: string; Cause: string };
  /** Pages (1-based) the RenderPages map loses, as a crashed child would. */
  readonly failPages: Set<number>;
  /** Textract's DetectDocumentText (no text on any page unless replaced). */
  detector: TextDetector;
}

export function harness(db: Database): Harness {
  const objects = new Map<string, MemoryObject>();
  return {
    db,
    objects,
    store: memoryObjectStore(objects),
    tmpDir: mkdtempSync(join(tmpdir(), 'cdl-process-')),
    maxInputPixels: 400_000_000,
    prober: recordedProber({ objects }),
    failPages: new Set(),
    detector: recordedDetector('textract-photo-page.json'),
  };
}

/** Validates and approves a batch of `sheet` and `files` (path -> bytes), all uploaded. */
export async function approvedBatch(
  h: Harness,
  sheet: string,
  files: Record<string, Uint8Array>,
): Promise<IngestBatch> {
  const { batch: created } = await createBatch(h.db, { label: 'processing' }, actor);
  const uploads = new Map<string, Uint8Array>();
  uploads.set(batchSheetKey(created.id), new TextEncoder().encode(sheet));
  for (const [path, body] of Object.entries(files)) {
    uploads.set(batchFileKey(created.id, path), body);
  }
  const run = await startValidation(h.db, created.id, actor);
  await validateBatch(
    {
      db: h.db,
      storage: memoryBatchStorage(uploads),
      ...(h.ingestibleWorkTypes !== undefined
        ? { ingestibleWorkTypes: h.ingestibleWorkTypes }
        : {}),
    },
    { batchId: run.id, version: run.version },
  );
  const validated = await getBatch(h.db, created.id);
  if (validated?.status !== 'valid') {
    const rows = await listBatchRows(h.db, created.id, { limit: 100 });
    throw new Error(
      `Batch is ${validated?.status}: ${JSON.stringify(rows.items.map((r) => r.errors))}`,
    );
  }
  // The ingest bucket holds what was validated, under the ETags the validator recorded.
  for (const row of (await listBatchRows(h.db, created.id, { limit: 100 })).items) {
    for (const file of [row.data.file, row.data.captions]) {
      const body = file !== undefined ? uploads.get(file.key) : undefined;
      if (file !== undefined && body !== undefined) {
        h.objects.set(`${BUCKETS.ingest}/${file.key}`, { body, etag: file.etag });
      }
    }
  }
  const { batch } = await approveBatch(h.db, created.id, validated.version, actor);
  return batch;
}

/** A ProcessFileSet state as the steps receive it. */
type State = ProcessingItem & {
  results: Record<string, unknown>;
  error?: { Error: string; Cause: string };
};

/** What Step Functions puts at the Catch's result path for a Lambda error. */
function caught(error: unknown): { Error: string; Cause: string } {
  // A failed task of a service integration (the MediaConvert job) reports its own.
  if (error instanceof Error && 'Error' in error && 'Cause' in error) {
    return { Error: String(error.Error), Cause: String(error.Cause) };
  }
  const failure = error instanceof Error ? error : new Error(String(error));
  return {
    Error: failure.name === PERMANENT_ERROR ? PERMANENT_ERROR : failure.name,
    Cause: JSON.stringify({ errorType: failure.name, errorMessage: failure.message, trace: [] }),
  };
}

export interface FileSetOutcome {
  readonly state: State;
  /** The steps that ran, in order. */
  readonly ran: string[];
  readonly failed: boolean;
}

/**
 * One ProcessFileSet execution: the steps in order, any error → mark-failed (no retries). A step
 * with a condition runs only when it holds then, as the state machine's Choice states decide.
 */
export async function processFileSet(h: Harness, item: ProcessingItem): Promise<FileSetOutcome> {
  const state: State = { ...item, results: {} };
  const ran: string[] = [];
  const common = { db: h.db, store: h.store, ingestBucket: BUCKETS.ingest };
  const steps: [string, () => Promise<unknown>, (() => boolean)?][] = [
    ['mime', () => handleMime(common, state)],
    ['digest', () => handleDigest(common, state)],
    ['exif', () => handleExif(common, state)],
    ['master', () => handleMaster({ ...common, mastersBucket: BUCKETS.masters }, state)],
  ];
  const pyramid = () =>
    handlePyramid(
      {
        db: h.db,
        store: h.store,
        mastersBucket: BUCKETS.masters,
        derivativesBucket: BUCKETS.derivatives,
        limits: { maxInputPixels: h.maxInputPixels },
        tmpDir: h.tmpDir,
      },
      state,
    );
  const pages = { ...common, mastersBucket: BUCKETS.masters, tmpDir: h.tmpDir };
  const render = async () => {
    // The RenderPages map: every item, failures tolerated (the cover step reports them).
    const split = state.results['pages'] as PagesResult;
    const list = h.objects.get(`${split.bucket}/${split.itemsKey}`);
    const items = JSON.parse(new TextDecoder().decode(list?.body)) as PageItem[];
    const outcomes = [];
    for (const page of items) {
      if (h.failPages.has(page.seq)) continue;
      outcomes.push(
        await handlePage(
          {
            ...pages,
            derivativesBucket: BUCKETS.derivatives,
            maxInputPixels: h.maxInputPixels,
            detector: h.detector,
          },
          page,
        ).catch((error: unknown) => ({ seq: page.seq, error })),
      );
    }
    return outcomes;
  };
  const cover = () => handleCover({ ...pages, derivativesBucket: BUCKETS.derivatives }, state);
  if (item.role === 'A' && item.workType === 'image') {
    // MediaKind and TiffPages (S16h): a TIFF is split; one of several pages goes through
    // RenderPages and the cover, anything else through the pyramid step.
    const tiff = () => (state.results['mime'] as MimeResult | undefined)?.mime === 'image/tiff';
    const paged = () => tiff() && (state.results['pages'] as PagesResult).pageCount > 1;
    steps.push(
      [
        'pages',
        () => handleTiffSplit({ ...pages, artifactsBucket: BUCKETS.artifacts }, state),
        tiff,
      ],
      ['render', render, paged],
      ['pyramid', cover, paged],
      ['pyramid', pyramid, () => !paged()],
    );
  }
  if (item.role === 'A' && isAvWorkType(item.workType)) {
    const buckets = {
      mastersBucket: BUCKETS.masters,
      mediaBucket: BUCKETS.media,
      derivativesBucket: BUCKETS.derivatives,
    };
    steps.push(
      [
        'probe',
        () => handleProbe({ db: h.db, prober: h.prober, stage: 'cdl-dev-x', ...buckets }, state),
      ],
      [
        'transcode',
        () => {
          if (h.failJob !== undefined) return Promise.reject(Object.assign(new Error(), h.failJob));
          return simulateJob(h, (state.results['probe'] as ProbeStepResult).settings);
        },
      ],
      ['collect', () => handleCollect({ ...common, ...buckets }, state)],
    );
    if (item.workType === 'video') steps.push(['pyramid', pyramid]);
  }
  if (item.role === 'A' && item.workType === 'document') {
    steps.push(
      [
        'pages',
        () =>
          handleSplit(
            { ...pages, artifactsBucket: BUCKETS.artifacts, mediaBucket: BUCKETS.media },
            state,
          ),
      ],
      ['render', render],
      ['pyramid', cover],
    );
  }
  try {
    for (const [name, run, when] of steps) {
      if (when !== undefined && !when()) continue;
      ran.push(name);
      const result = await run();
      if (name !== 'render') state.results[name] = result;
    }
    ran.push('finalize');
    await handleFinalize({ db: h.db }, { action: 'finalize', state });
    return { state, ran, failed: false };
  } catch (error) {
    state.error = caught(error);
    await handleFinalize({ db: h.db }, { action: 'mark-failed', state });
    return { state, ran, failed: true };
  }
}

const EXECUTION = 'arn:aws:states:us-east-1:123456789012:execution:cdl-dev-x-ingest-batch:';

/** One IngestBatch execution: start, every item of the manifest, finish. */
export async function processBatch(
  h: Harness,
  batchId: string,
  execution = 'run-1',
): Promise<{ start: StartResult; outcomes: FileSetOutcome[]; status: string | undefined }> {
  const deps = { db: h.db, store: h.store, artifactsBucket: BUCKETS.artifacts };
  const start = (await handleBatch(deps, {
    action: 'start',
    batchId,
    executionArn: `${EXECUTION}${execution}`,
  })) as StartResult;
  const outcomes: FileSetOutcome[] = [];
  if (start.process) {
    const manifest = h.objects.get(`${start.bucket}/${start.itemsKey}`);
    const items = JSON.parse(new TextDecoder().decode(manifest?.body)) as ProcessingItem[];
    for (const item of items) outcomes.push(await processFileSet(h, item));
    await handleBatch(deps, {
      action: 'finish',
      batchId,
      report: { Bucket: start.bucket, Key: `${start.resultsPrefix}/map-run/manifest.json` },
    });
  }
  return { start, outcomes, status: (await getBatch(h.db, batchId))?.status };
}
