import { Duration, Size, Stack, Validations, type CfnElement } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as sns from 'aws-cdk-lib/aws-sns';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { join } from 'node:path';
import {
  MASTER_PREFIX,
  MEDIA_PREFIX,
  PYRAMID_PREFIX,
  TEXT_PREFIX,
  WORK_PREFIX,
} from '../../../packages/iiif-image/src/pairtree.js';
import { PYRAMID_MAX_INPUT_PIXELS } from '../../../packages/ingest/src/process/pyramid.js';
import { resourceName, type StageConfig } from '../stages.js';
import { CdlFunction, REPO_ROOT } from './cdl-function.js';
import { dataApiEnvironment, grantDataApiAccess, type DataApiDatabase } from './data-api-access.js';
import { sharpForLambdaArm64 } from './iiif-image-service.js';

/** Key prefix of batch uploads (ingest bucket) and of batch manifests and reports (artifacts). */
const BATCHES_PREFIX = 'batches/';

/** Error name of step failures that retrying cannot fix (`PERMANENT_ERROR` in `@cdl/ingest`). */
export const PERMANENT_ERROR = 'PermanentError';

/** Build plan §6.12: at most 10 file sets in flight per batch (Map MaxConcurrency). */
export const MAP_MAX_CONCURRENCY = 10;

/** Build plan §6.4 sizes the pyramid step for 8 GB; the sandbox's quota is 3008 MB (ADR 0026). */
export const PYRAMID_MEMORY_MB = 3008;
/** Build plan §6.12: reserved concurrency 10 for pyramids. */
export const PYRAMID_RESERVED_CONCURRENCY = 10;

/** The longest a MediaConvert job may run (S16b, ADR 0033: masters run at most 6 hours). */
export const TRANSCODE_TIMEOUT = Duration.hours(3);
/** ADR 0034: pages of one PDF rendered at once (RenderPages MaxConcurrency)... */
export const PDF_PAGE_MAX_CONCURRENCY = 10;
/** ...and of all PDFs of the stage (the page function's reserved concurrency). */
export const PDF_PAGE_RESERVED_CONCURRENCY = 10;

/** Where the page and split functions find PDFium's WebAssembly (copied beside the bundle). */
const PDFIUM_WASM = '/var/task/pdfium.wasm';

/**
 * Bundling hooks that copy `pdfium.wasm` of `@hyzyla/pdfium` and PDFium's licence beside the
 * bundle (esbuild bundles the JavaScript but not the WebAssembly it loads), after any other
 * hooks.
 */
function withPdfiumWasm(hooks?: nodejs.ICommandHooks): nodejs.ICommandHooks {
  const wasm = join(REPO_ROOT, 'node_modules/@hyzyla/pdfium/dist/pdfium.wasm');
  const license = join(REPO_ROOT, 'packages/ingest/src/process/pdf/PDFIUM-LICENSE');
  return {
    beforeBundling: (input, output) => hooks?.beforeBundling(input, output) ?? [],
    beforeInstall: (input, output) => hooks?.beforeInstall(input, output) ?? [],
    afterBundling: (input, output) => [
      ...(hooks?.afterBundling(input, output) ?? []),
      `cp "${wasm}" "${output}/pdfium.wasm"`,
      `cp "${license}" "${output}/PDFIUM-LICENSE.txt"`,
    ],
  };
}

/**
 * Bundling hooks that install the decode-only OpenJPEG build of `@cornerstonejs/codec-openjpeg`
 * beside the bundle as a module of its own, which the pyramid step requires at run time (its
 * Emscripten loader reads `__dirname`, which an ESM bundle does not have; S16h, ADR 0037), with
 * OpenJPEG's licence, after any other hooks (sharp's moves `node_modules/` into place).
 */
function withOpenJpeg(hooks?: nodejs.ICommandHooks): nodejs.ICommandHooks {
  const from = join(REPO_ROOT, 'node_modules/@cornerstonejs/codec-openjpeg');
  const license = join(REPO_ROOT, 'packages/ingest/src/process/jpeg2000/OPENJPEG-LICENSE');
  return {
    beforeBundling: (input, output) => hooks?.beforeBundling(input, output) ?? [],
    beforeInstall: (input, output) => hooks?.beforeInstall(input, output) ?? [],
    afterBundling: (input, output) => {
      const to = `${output}/node_modules/@cornerstonejs/codec-openjpeg`;
      return [
        ...(hooks?.afterBundling(input, output) ?? []),
        [
          `mkdir -p "${to}/dist"`,
          `cp "${from}/package.json" "${to}/package.json"`,
          `cp "${from}/dist/openjpegwasm_decode.js" "${from}/dist/openjpegwasm_decode.wasm" "${to}/dist/"`,
          `cp "${license}" "${output}/OPENJPEG-LICENSE.txt"`,
        ].join(' && '),
      ];
    },
  };
}

const STATE_MACHINE_NAME = 'ingest-batch';

/** The IngestBatch state machine's name; deterministic so the Api stack can grant it literally. */
export function ingestStateMachineName(stage: StageConfig): string {
  return resourceName(stage, STATE_MACHINE_NAME);
}

export interface IngestWorkflowBuckets {
  readonly ingest: string;
  readonly masters: string;
  readonly derivatives: string;
  readonly artifacts: string;
  /** Streams and caption tracks (S16b), download copies of PDFs (S16d; ADR 0032, 0034). */
  readonly media: string;
}

export interface IngestWorkflowProps {
  readonly stage: StageConfig;
  readonly database: DataApiDatabase;
  /** Bucket names (deterministic, so the policies are literal ARNs). */
  readonly buckets: IngestWorkflowBuckets;
  readonly alarmTopic: sns.ITopic;
  /** Functions may update only after this ran (the migrator Trigger). */
  readonly executeAfter: { executeBefore(...scopes: Construct[]): void };
}

interface StepSpec {
  readonly id: string;
  readonly name: string;
  readonly entry: string;
  readonly description: string;
  readonly memorySize: number;
  readonly timeout: Duration;
}

/**
 * Batch processing (build plan §4, §6.1, §6.4; ADR 0025): the IngestBatch Standard state machine
 * and its step functions.
 *
 *   Start → [Distributed Map over the batch's item manifest, Standard child executions:
 *            mime → digest → exif → master → MediaKind
 *              → access file of an image work: pyramid; a TIFF is split first (S16h,
 *                ADR 0037), and one of several pages goes through RenderPages and the cover
 *                like a PDF
 *              → access file of a video or audio work (S16b, ADR 0033): probe → transcode
 *                (MediaConvert, `.sync`) → collect → (video: poster)
 *              → access file of a document work (a PDF, S16d, ADR 0034): split → pages
 *                (RenderPages, a nested Distributed Map; each page also reads its text, S16e,
 *                ADR 0036) → cover
 *              → finalize,
 *            each step retried with backoff, any failure → mark-failed]
 *         → Finish (counts, status, the ResultWriter report)
 *
 * Every step records itself in `file_set_steps` and is skipped once it succeeded, so retries and
 * restarted executions do no work twice.
 */
export class IngestWorkflow extends Construct {
  readonly stateMachine: sfn.StateMachine;
  readonly functions: Readonly<Record<string, CdlFunction>>;
  readonly pyramidFunction: CdlFunction;
  /** The role MediaConvert jobs run under: reads masters, writes streams and frame captures. */
  readonly mediaConvertRole: iam.Role;

  constructor(scope: Construct, id: string, props: IngestWorkflowProps) {
    super(scope, id);
    const { stage, database, buckets } = props;
    const partition = Stack.of(this).partition;
    const objects = (bucket: string, prefix: string) =>
      `arn:${partition}:s3:::${bucket}/${prefix}*`;
    const uploads = objects(buckets.ingest, BATCHES_PREFIX);
    const masters = objects(buckets.masters, MASTER_PREFIX);
    const pyramids = objects(buckets.derivatives, PYRAMID_PREFIX);
    const reports = objects(buckets.artifacts, BATCHES_PREFIX);
    const media = objects(buckets.media, MEDIA_PREFIX);
    const work = objects(buckets.derivatives, WORK_PREFIX);
    const rawText = objects(buckets.derivatives, TEXT_PREFIX);

    const make = (spec: StepSpec, extra: Partial<ConstructorParameters<typeof CdlFunction>[2]>) => {
      const fn = new CdlFunction(this, spec.id, {
        stage,
        name: spec.name,
        description: spec.description,
        entry: join(REPO_ROOT, 'packages/ingest/src/lambda', spec.entry),
        memorySize: spec.memorySize,
        timeout: spec.timeout,
        alarmTopic: props.alarmTopic,
        ...extra,
        environment: {
          ...dataApiEnvironment(database),
          CDL_INGEST_BUCKET: buckets.ingest,
          ...extra.environment,
        },
      });
      grantDataApiAccess(database, fn.function);
      props.executeAfter.executeBefore(fn.function);
      return fn;
    };
    /** A literal-ARN grant on one key prefix of one stage bucket, acknowledged for cdk-nag. */
    const allow = (fn: CdlFunction, sid: string, actionList: string[], resource: string) => {
      fn.role.addToPolicy(
        new iam.PolicyStatement({ sid, actions: actionList, resources: [resource] }),
      );
      Validations.of(fn.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${resource}]`,
        reason:
          'Works on the objects of any batch or file set: keys start with batch ids or ' +
          'file-set pairtrees, so the grant is scoped to one prefix of one stage bucket.',
      });
    };

    const batch = make(
      {
        id: 'BatchFunction',
        name: 'ingest-batch',
        entry: 'batch.ts',
        description: `Starts and finishes IngestBatch runs of ${stage.prefix}`,
        memorySize: 1024,
        timeout: Duration.minutes(5),
      },
      { environment: { CDL_ARTIFACTS_BUCKET: buckets.artifacts } },
    );
    allow(batch, 'WriteItemManifests', ['s3:PutObject'], reports);

    const mime = make(
      {
        id: 'MimeFunction',
        name: 'ingest-mime',
        entry: 'mime.ts',
        description: `Sniffs the media type of uploads of ${stage.prefix}`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      {},
    );
    const digest = make(
      {
        id: 'DigestFunction',
        name: 'ingest-digest',
        entry: 'digest.ts',
        description: `Full-object SHA-256 and MD5 of uploads of ${stage.prefix}`,
        // Network throughput and the hashing CPU both scale with memory.
        memorySize: 1769,
        timeout: Duration.minutes(15),
      },
      {},
    );
    const exif = make(
      {
        id: 'ExifFunction',
        name: 'ingest-exif',
        entry: 'exif.ts',
        description: `Reads TIFF/EXIF tags of uploads of ${stage.prefix}`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      {},
    );
    for (const fn of [mime, digest, exif]) {
      allow(fn, 'ReadBatchUploads', ['s3:GetObject'], uploads);
    }

    const master = make(
      {
        id: 'MasterFunction',
        name: 'ingest-master',
        entry: 'master.ts',
        description: `Copies uploads of ${stage.prefix} into the masters bucket, verified`,
        memorySize: 512,
        timeout: Duration.minutes(10),
      },
      { environment: { CDL_MASTERS_BUCKET: buckets.masters } },
    );
    allow(master, 'ReadBatchUploads', ['s3:GetObject'], uploads);
    // PutObject writes the copy; GetObject lets it read the copy's checksum back.
    allow(master, 'WriteMasters', ['s3:PutObject', 's3:GetObject'], masters);

    this.pyramidFunction = make(
      {
        id: 'PyramidFunction',
        name: 'ingest-pyramid',
        entry: 'pyramid.ts',
        description: `Builds IIIF pyramid TIFFs of ${stage.prefix} through /tmp (sharp, OpenJPEG)`,
        memorySize: PYRAMID_MEMORY_MB,
        timeout: Duration.minutes(15),
      },
      {
        environment: {
          CDL_MASTERS_BUCKET: buckets.masters,
          CDL_DERIVATIVES_BUCKET: buckets.derivatives,
          CDL_PYRAMID_MAX_PIXELS: String(PYRAMID_MAX_INPUT_PIXELS),
        },
        ephemeralStorageSize: Size.gibibytes(10),
        reservedConcurrentExecutions: PYRAMID_RESERVED_CONCURRENCY,
        externalModules: ['sharp'],
        commandHooks: withOpenJpeg(sharpForLambdaArm64()),
      },
    );
    allow(this.pyramidFunction, 'ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], masters);
    allow(this.pyramidFunction, 'WritePyramids', ['s3:PutObject'], pyramids);
    // Video posters are pyramids of frame captures (S16b).
    allow(this.pyramidFunction, 'ReadFrameCaptures', ['s3:GetObject'], work);

    // Video and audio (S16b, ADR 0033).
    this.mediaConvertRole = new iam.Role(this, 'MediaConvertRole', {
      description: `MediaConvert jobs of ${stage.prefix}: masters in, streams and frames out`,
      assumedBy: new iam.ServicePrincipal('mediaconvert.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': Stack.of(this).account } },
      }),
    });
    for (const [sid, actionList, resource] of [
      ['ReadMasters', ['s3:GetObject'], masters],
      ['WriteStreams', ['s3:PutObject'], media],
      ['WriteFrameCaptures', ['s3:PutObject'], work],
    ] as const) {
      this.mediaConvertRole.addToPolicy(
        new iam.PolicyStatement({ sid, actions: [...actionList], resources: [resource] }),
      );
      Validations.of(this.mediaConvertRole).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${resource}]`,
        reason:
          'Transcodes any file set: keys start with file-set pairtrees, so the grant is ' +
          'scoped to one prefix of one stage bucket.',
      });
    }
    const probe = make(
      {
        id: 'ProbeFunction',
        name: 'ingest-probe',
        entry: 'probe.ts',
        description: `Probes video and audio masters of ${stage.prefix} (MediaConvert)`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      {
        environment: {
          CDL_MASTERS_BUCKET: buckets.masters,
          CDL_MEDIA_BUCKET: buckets.media,
          CDL_DERIVATIVES_BUCKET: buckets.derivatives,
          CDL_STAGE: stage.prefix,
        },
        // Probe is newer than the runtime's SDK.
        bundleAwsSdk: true,
      },
    );
    // Probe reads the master with the caller's credentials.
    allow(probe, 'ReadMasters', ['s3:GetObject'], masters);
    probe.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ProbeMedia',
        actions: ['mediaconvert:Probe'],
        resources: ['*'],
      }),
    );
    Validations.of(probe.role).acknowledge({
      id: 'AwsSolutions-IAM5[Action::mediaconvert:Probe]',
      reason: 'MediaConvert Probe supports no resource-level permissions.',
    });
    const collect = make(
      {
        id: 'MediaCollectFunction',
        name: 'ingest-media-collect',
        entry: 'media-collect.ts',
        description: `Records the streams and caption tracks of ${stage.prefix}`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      {
        environment: {
          CDL_MEDIA_BUCKET: buckets.media,
          CDL_DERIVATIVES_BUCKET: buckets.derivatives,
        },
      },
    );
    // Caption files are copied from the batch's uploads next to the stream.
    allow(collect, 'ReadBatchUploads', ['s3:GetObject'], uploads);
    allow(collect, 'WriteCaptions', ['s3:PutObject', 's3:GetObject'], media);
    collect.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListFrameCaptures',
        actions: ['s3:ListBucket'],
        resources: [`arn:${partition}:s3:::${buckets.derivatives}`],
        conditions: { StringLike: { 's3:prefix': [`${WORK_PREFIX}*`] } },
      }),
    );

    // PDFs (ADR 0034): split, then each page on its own (one page per invocation), then the cover.
    const pdfSplit = make(
      {
        id: 'PdfSplitFunction',
        name: 'ingest-pdf-split',
        entry: 'pdf-split.ts',
        description: `Splits PDFs of ${stage.prefix} into page rows (PDFium WASM)`,
        memorySize: PYRAMID_MEMORY_MB,
        timeout: Duration.minutes(10),
      },
      {
        environment: {
          CDL_MASTERS_BUCKET: buckets.masters,
          CDL_ARTIFACTS_BUCKET: buckets.artifacts,
          CDL_MEDIA_BUCKET: buckets.media,
          CDL_PDFIUM_WASM: PDFIUM_WASM,
        },
        ephemeralStorageSize: Size.gibibytes(10),
        commandHooks: withPdfiumWasm(),
      },
    );
    allow(pdfSplit, 'ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], masters);
    allow(pdfSplit, 'WritePageLists', ['s3:PutObject'], reports);
    allow(pdfSplit, 'WriteDownloadCopies', ['s3:PutObject', 's3:GetObject'], media);
    const pdfPage = make(
      {
        id: 'PdfPageFunction',
        name: 'ingest-pdf-page',
        entry: 'pdf-page.ts',
        description: `Renders one page of a PDF or multi-page TIFF of ${stage.prefix} into a pyramid TIFF; reads PDF page text`,
        memorySize: PYRAMID_MEMORY_MB,
        timeout: Duration.minutes(5),
      },
      {
        environment: {
          CDL_MASTERS_BUCKET: buckets.masters,
          CDL_DERIVATIVES_BUCKET: buckets.derivatives,
          CDL_PDFIUM_WASM: PDFIUM_WASM,
          // TIFF pages take the pyramid step's limit (S16h).
          CDL_PYRAMID_MAX_PIXELS: String(PYRAMID_MAX_INPUT_PIXELS),
        },
        ephemeralStorageSize: Size.gibibytes(10),
        reservedConcurrentExecutions: PDF_PAGE_RESERVED_CONCURRENCY,
        externalModules: ['sharp'],
        commandHooks: withPdfiumWasm(sharpForLambdaArm64()),
      },
    );
    allow(pdfPage, 'ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], masters);
    allow(pdfPage, 'WritePyramids', ['s3:PutObject'], pyramids);
    // Page text (S16e, ADR 0036): Textract reads the page image sent in the request (no S3
    // access of its own); its raw responses are kept beside the pyramids.
    allow(pdfPage, 'WriteRawText', ['s3:PutObject'], rawText);
    pdfPage.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DetectPageText',
        actions: ['textract:DetectDocumentText'],
        resources: ['*'],
      }),
    );
    Validations.of(pdfPage.role).acknowledge({
      id: 'AwsSolutions-IAM5[Action::textract:DetectDocumentText]',
      reason: 'Textract DetectDocumentText supports no resource-level permissions.',
    });
    const pdfCover = make(
      {
        id: 'PdfCoverFunction',
        name: 'ingest-pdf-cover',
        entry: 'pdf-cover.ts',
        description: `Checks the pages of PDFs of ${stage.prefix} and copies their covers`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      { environment: { CDL_DERIVATIVES_BUCKET: buckets.derivatives } },
    );
    // A server-side copy of page 1's pyramid; GetObject also reads the copy's checksum back.
    allow(pdfCover, 'CopyCovers', ['s3:GetObject', 's3:PutObject'], pyramids);

    // Multi-page TIFFs (S16h, ADR 0037): counted from their directories by ranged reads, then
    // paged like a PDF (RenderPages, whose page function pyramids TIFF pages too, and the cover).
    const tiffSplit = make(
      {
        id: 'TiffSplitFunction',
        name: 'ingest-tiff-split',
        entry: 'tiff-split.ts',
        description: `Counts the pages of TIFFs of ${stage.prefix} and lists multi-page ones`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      {
        environment: {
          CDL_MASTERS_BUCKET: buckets.masters,
          CDL_ARTIFACTS_BUCKET: buckets.artifacts,
        },
      },
    );
    allow(tiffSplit, 'ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], masters);
    allow(tiffSplit, 'WritePageLists', ['s3:PutObject'], reports);

    const finalize = make(
      {
        id: 'FinalizeFunction',
        name: 'ingest-finalize',
        entry: 'finalize.ts',
        description: `Finalizes or fails file sets of ${stage.prefix} (one transaction each)`,
        memorySize: 512,
        timeout: Duration.minutes(2),
      },
      {},
    );
    this.functions = {
      batch,
      mime,
      digest,
      exif,
      master,
      pyramid: this.pyramidFunction,
      probe,
      collect,
      pdfSplit,
      pdfPage,
      pdfCover,
      tiffSplit,
      finalize,
    };

    this.stateMachine = this.buildStateMachine(stage, buckets, props.alarmTopic, {
      batch: batch.function,
      mime: mime.function,
      digest: digest.function,
      exif: exif.function,
      master: master.function,
      pyramid: this.pyramidFunction.function,
      probe: probe.function,
      collect: collect.function,
      pdfSplit: pdfSplit.function,
      pdfPage: pdfPage.function,
      pdfCover: pdfCover.function,
      tiffSplit: tiffSplit.function,
      finalize: finalize.function,
    });
  }

  /**
   * probe → transcode → collect → (video: poster) → finalize (S16b, ADR 0033). The transcode
   * task submits the job the probe step built and waits for it (`.sync`): Step Functions polls
   * the job through the account's managed EventBridge rule. A failed job is not retried; its
   * error code and message become the row's `transcode-failed` error.
   */
  private streamSteps(
    step: (id: string, name: string, attempts?: number) => tasks.LambdaInvoke,
    markFailed: sfn.IChainable,
    finalize: sfn.IChainable,
  ): sfn.IChainable {
    const transcode = new tasks.MediaConvertCreateJob(this, 'Transcode', {
      comment: 'Runs the MediaConvert job of the probe step on the Default queue and waits.',
      integrationPattern: sfn.IntegrationPattern.RUN_JOB,
      createJobRequest: {
        Role: this.mediaConvertRole.roleArn,
        Settings: sfn.JsonPath.objectAt('$.results.probe.settings'),
        UserMetadata: sfn.JsonPath.objectAt('$.results.probe.userMetadata'),
      },
      resultSelector: {
        jobId: sfn.JsonPath.stringAt('$.Job.Id'),
        outputGroups: sfn.JsonPath.listAt('$.Job.OutputGroupDetails'),
      },
      resultPath: '$.results.transcode',
      taskTimeout: sfn.Timeout.duration(TRANSCODE_TIMEOUT),
    });
    transcode.addRetry({
      errors: ['MediaConvert.TooManyRequestsException'],
      interval: Duration.seconds(10),
      backoffRate: 2,
      maxAttempts: 5,
      jitterStrategy: sfn.JitterType.FULL,
    });
    transcode.addCatch(markFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    const poster = new sfn.Choice(this, 'NeedsPoster', {
      comment: 'A video gets a poster: a pyramid of one of its frame captures.',
    })
      .when(
        sfn.Condition.stringEquals('$.workType', 'video'),
        // The pyramid function in its poster mode.
        step('Poster', 'pyramid', 1).next(finalize),
      )
      .otherwise(finalize);
    return step('Probe', 'probe').next(transcode).next(step('Collect', 'collect')).next(poster);
  }

  private buildStateMachine(
    stage: StageConfig,
    buckets: IngestWorkflowBuckets,
    alarmTopic: sns.ITopic,
    fns: Readonly<Record<string, lambda.IFunction>>,
  ): sfn.StateMachine {
    const fn = (name: string): lambda.IFunction => {
      const found = fns[name];
      if (found === undefined) throw new Error(`No function ${name}`);
      return found;
    };
    const invoke = (id: string, name: string, props: Partial<tasks.LambdaInvokeProps> = {}) =>
      new tasks.LambdaInvoke(this, id, {
        lambdaFunction: fn(name),
        payloadResponseOnly: true,
        retryOnServiceExceptions: true,
        ...props,
      });
    /**
     * Steps that fail permanently are not retried; throttled invocations (other batches using
     * the reserved pyramid concurrency) wait their turn; anything else is retried `attempts`
     * times, with backoff.
     */
    const withRetries = <T extends sfn.TaskStateBase>(task: T, attempts: number): T => {
      task.addRetry({ errors: [PERMANENT_ERROR], maxAttempts: 0 });
      task.addRetry({
        errors: ['Lambda.TooManyRequestsException'],
        interval: Duration.seconds(10),
        backoffRate: 2,
        maxAttempts: 8,
        maxDelay: Duration.minutes(5),
        jitterStrategy: sfn.JitterType.FULL,
      });
      task.addRetry({
        errors: [sfn.Errors.ALL],
        interval: Duration.seconds(5),
        backoffRate: 2,
        maxAttempts: attempts,
        jitterStrategy: sfn.JitterType.FULL,
      });
      return task;
    };

    // ProcessFileSet: the Distributed Map's Standard child workflow, one per file set.
    const fileSetFailed = new sfn.Fail(this, 'FileSetFailed', {
      comment: 'The file set and its row are marked failed; the batch goes on.',
      errorPath: '$.error.Error',
      causePath: '$.error.Cause',
    });
    const markFailed = invoke('MarkFailed', 'finalize', {
      comment: 'Catch of every step: the file set and its row fail with the error.',
      payload: sfn.TaskInput.fromObject({
        action: 'mark-failed',
        state: sfn.JsonPath.entirePayload,
      }),
      resultPath: '$.failed',
    }).next(fileSetFailed);
    /** Function `name` as step `id`; its result goes to `$.results.<result>` (the name by default). */
    const step = (id: string, name: string, attempts = 2, result = name) => {
      const task = withRetries(invoke(id, name, { resultPath: `$.results.${result}` }), attempts);
      task.addCatch(markFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
      return task;
    };
    const finalize = withRetries(
      invoke('Finalize', 'finalize', {
        payload: sfn.TaskInput.fromObject({
          action: 'finalize',
          state: sfn.JsonPath.entirePayload,
        }),
        resultPath: '$.finalized',
      }),
      2,
    );
    finalize.addCatch(markFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    // RenderPages (ADR 0034): a nested Distributed Map over the split step's page list (of a PDF,
    // or of a multi-page TIFF, ADR 0037), one Standard child per page. Failed pages are tolerated here and reported by the cover step,
    // which names the page and its error; results go to S3, so a long PDF's outcomes never
    // reach the 256 KiB state limit.
    const renderPages = new sfn.DistributedMap(this, 'RenderPages', {
      comment: 'Renders every page of the PDF or TIFF into its own pyramid, at most 10 at a time.',
      label: 'RenderPages',
      mapExecutionType: sfn.StateMachineType.STANDARD,
      maxConcurrency: PDF_PAGE_MAX_CONCURRENCY,
      toleratedFailurePercentage: 100,
      itemReader: new sfn.S3JsonItemReader({
        bucketNamePath: sfn.JsonPath.stringAt('$.results.pages.bucket'),
        key: sfn.JsonPath.stringAt('$.results.pages.itemsKey'),
      }),
      resultWriterV2: new sfn.ResultWriterV2({
        bucketNamePath: sfn.JsonPath.stringAt('$.results.pages.bucket'),
        prefix: sfn.JsonPath.stringAt('$.results.pages.resultsPrefix'),
      }),
      resultPath: '$.rendered',
    });
    renderPages.itemProcessor(withRetries(invoke('RenderPage', 'pdfPage'), 2));
    renderPages.addCatch(markFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    renderPages.next(step('PdfCover', 'pdfCover', 2, 'pyramid')).next(finalize);
    // Each attempt may take minutes: retried once.
    const pyramid = step('Pyramid', 'pyramid', 1).next(finalize);
    const tiffPages = step('SplitTiff', 'tiffSplit', 2, 'pages').next(
      new sfn.Choice(this, 'TiffPages', {
        comment: 'A TIFF of several pages is paged like a PDF; one page keeps its pyramid.',
      })
        .when(sfn.Condition.numberGreaterThan('$.results.pages.pageCount', 1), renderPages)
        .otherwise(pyramid),
    );
    const accessFileOf = (workType: string) =>
      sfn.Condition.and(
        sfn.Condition.stringEquals('$.role', 'A'),
        sfn.Condition.stringEquals('$.workType', workType),
      );
    const mediaKind = new sfn.Choice(this, 'MediaKind', {
      comment:
        'Access files get the derivatives of their kind: an image its IIIF pyramid (a TIFF ' +
        'is split first), video and audio a stream, a PDF its pages and cover; preservation ' +
        'files none.',
    })
      .when(
        sfn.Condition.and(
          sfn.Condition.stringEquals('$.role', 'A'),
          sfn.Condition.stringEquals('$.workType', 'image'),
          sfn.Condition.isPresent('$.results.mime.mime'),
          sfn.Condition.stringEquals('$.results.mime.mime', 'image/tiff'),
        ),
        tiffPages,
      )
      .when(accessFileOf('image'), pyramid)
      .when(
        sfn.Condition.and(
          sfn.Condition.stringEquals('$.role', 'A'),
          sfn.Condition.or(
            sfn.Condition.stringEquals('$.workType', 'video'),
            sfn.Condition.stringEquals('$.workType', 'audio'),
          ),
        ),
        this.streamSteps(step, markFailed, finalize),
      )
      .when(accessFileOf('document'), step('SplitPdf', 'pdfSplit', 1, 'pages').next(renderPages))
      .otherwise(finalize);
    const processFileSet = step('Mime', 'mime')
      .next(step('Digest', 'digest'))
      .next(step('Exif', 'exif'))
      .next(step('Master', 'master'))
      .next(mediaKind);

    // IngestBatch.
    const finishFailed = invoke('FinishFailed', 'batch', {
      comment: 'The workflow itself failed: the batch and its unfinished rows fail.',
      payload: sfn.TaskInput.fromObject({
        action: 'finish',
        batchId: sfn.JsonPath.stringAt('$.batchId'),
        error: sfn.JsonPath.objectAt('$.error'),
      }),
      resultPath: '$.finished',
    }).next(
      new sfn.Fail(this, 'BatchFailed', { errorPath: '$.error.Error', causePath: '$.error.Cause' }),
    );
    const start = withRetries(
      invoke('Start', 'batch', {
        comment: 'approved → running; creates the works and file sets and the item manifest.',
        payload: sfn.TaskInput.fromObject({
          action: 'start',
          batchId: sfn.JsonPath.stringAt('$.batchId'),
          executionArn: sfn.JsonPath.executionId,
        }),
        resultPath: '$.start',
      }),
      2,
    );
    start.addCatch(finishFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    const map = new sfn.DistributedMap(this, 'ProcessFileSets', {
      comment: 'ProcessFileSet for every item of the manifest; failed items fail only their row.',
      label: 'ProcessFileSets',
      mapExecutionType: sfn.StateMachineType.STANDARD,
      maxConcurrency: MAP_MAX_CONCURRENCY,
      toleratedFailurePercentage: 100,
      itemReader: new sfn.S3JsonItemReader({
        bucketNamePath: sfn.JsonPath.stringAt('$.start.bucket'),
        key: sfn.JsonPath.stringAt('$.start.itemsKey'),
      }),
      resultWriterV2: new sfn.ResultWriterV2({
        bucketNamePath: sfn.JsonPath.stringAt('$.start.bucket'),
        prefix: sfn.JsonPath.stringAt('$.start.resultsPrefix'),
      }),
      resultPath: '$.map',
    });
    map.itemProcessor(processFileSet);
    map.addCatch(finishFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    const finish = withRetries(
      invoke('Finish', 'batch', {
        comment: 'Counts the rows and sets completed or completed_with_errors.',
        payload: sfn.TaskInput.fromObject({
          action: 'finish',
          batchId: sfn.JsonPath.stringAt('$.batchId'),
          report: sfn.JsonPath.objectAt('$.map.ResultWriterDetails'),
        }),
        resultPath: '$.finished',
      }),
      2,
    );
    finish.addCatch(finishFailed, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    const definition = start.next(
      new sfn.Choice(this, 'AnythingToProcess', {
        comment: 'A batch that already finished is left alone.',
      })
        .when(sfn.Condition.booleanEquals('$.start.process', true), map.next(finish))
        .otherwise(new sfn.Succeed(this, 'AlreadyProcessed')),
    );

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/${stage.prefix}/states/${STATE_MACHINE_NAME}`,
      retention: stage.logRetention,
      removalPolicy: stage.removalPolicy,
    });
    const stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: ingestStateMachineName(stage),
      comment: `IngestBatch of ${stage.prefix} (build plan §6.1; ADR 0025)`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      logs: {
        destination: logGroup,
        level: stage.stepFunctionsLogLevel === 'ALL' ? sfn.LogLevel.ALL : sfn.LogLevel.ERROR,
        includeExecutionData: true,
      },
      tracingEnabled: true,
      removalPolicy: stage.removalPolicy,
    });

    if (stage.stepFunctionsLogLevel !== 'ALL') {
      Validations.of(stateMachine).acknowledge({
        id: 'AwsSolutions-SF1',
        reason:
          'Build plan §6.9: demo logs Step Functions at ERROR (30 days); dev and test log ALL. ' +
          'Execution history keeps every event for 90 days either way.',
      });
    }

    // The Distributed Map reads the item manifest and writes its results under batches/ of the
    // artifacts bucket (bucket and keys come from the start step, so CDK grants nothing itself).
    const reports = `arn:${Stack.of(this).partition}:s3:::${buckets.artifacts}/${BATCHES_PREFIX}*`;
    stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadItemManifests',
        actions: ['s3:GetObject'],
        resources: [reports],
      }),
    );
    stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'WriteMapResults',
        actions: ['s3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        resources: [reports],
      }),
    );
    Validations.of(stateMachine).acknowledge(
      {
        id: `AwsSolutions-IAM5[Resource::${reports}]`,
        reason:
          'Reads item manifests and writes Distributed Map results of any batch: keys are ' +
          'batches/<batch id>/..., one prefix of the stage artifacts bucket.',
      },
      {
        id: 'AwsSolutions-IAM5[Resource::*]',
        reason:
          'Step Functions log delivery and X-Ray (logs:CreateLogDelivery and friends, ' +
          'xray:PutTraceSegments) support no resource-level permissions.',
      },
    );
    const stack = Stack.of(this);
    const logicalId = (construct: Construct) =>
      stack.getLogicalId(construct.node.defaultChild as CfnElement);
    for (const step of Object.values(fns)) {
      Validations.of(stateMachine).acknowledge({
        id: `AwsSolutions-IAM5[Resource::<${logicalId(step)}.Arn>:*]`,
        reason: 'Invokes the step function by version or alias too (CDK grants `<function>:*`).',
      });
    }
    // The Distributed Map runs its child executions under the state machine itself.
    const name = JSON.stringify({
      'Fn::Select': [6, { 'Fn::Split': [':', { Ref: logicalId(stateMachine) }] }],
    });
    const executions = `arn:${stack.partition}:states:${stack.region}:${stack.account}:execution:${name}`;
    for (const resource of [
      `${executions}:*`,
      `${executions}/ProcessFileSets:*`,
      `${executions}/RenderPages:*`,
    ]) {
      Validations.of(stateMachine).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${resource}]`,
        reason:
          'The Distributed Maps describe and stop their own child executions (CDK grants ' +
          'executions of this state machine and of its ProcessFileSets and RenderPages map runs).',
      });
    }

    const failures = new cloudwatch.Alarm(this, 'Failures', {
      alarmName: `${ingestStateMachineName(stage)}-failures`,
      alarmDescription: `IngestBatch executions of ${stage.prefix} failed`,
      metric: stateMachine.metricFailed({
        period: Duration.minutes(5),
        statistic: cloudwatch.Stats.SUM,
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      actionsEnabled: stage.alarmsEnabled,
    });
    failures.addAlarmAction(new actions.SnsAction(alarmTopic));
    return stateMachine;
  }
}
