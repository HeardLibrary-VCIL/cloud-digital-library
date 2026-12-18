import { Logger } from '@aws-lambda-powertools/logger';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createDataApiDatabase, dataApiConfigFromEnv, imageEmbeddingCounts } from '@cdl/db';
import type { Context, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { z } from 'zod';
import { backfillImages, type BackfillOutcome } from '../backfill.js';
import { handleEmbedEvents, transcriptContinuationBody, type EmbedDeps } from '../embed.js';
import { functionUrlOf, iiifImageSource } from '../iiif.js';
import { EVENTS_ENV, NOVA_MME, novaMmeModel, TRANSCRIPT_NOVA_MME } from '../layout.js';
import { novaImageEmbedder, novaTextEmbedder } from '../nova.js';

/**
 * The content-embedder Lambda (S14a, ADR 0040). Two entry points:
 * - SQS batches of `file-set-added` and `transcript-updated` events from the stage bus (partial
 *   batch responses);
 * - `{ backfill: { after?, dryRun?, retryRefused? } }`, invoked by `npm run embed:backfill`,
 *   which embeds what has no current vector and continues itself asynchronously until done.
 * Transcripts whose windows do not all fit in one invocation continue through a message on the
 * embedder's own queue (S2), so they keep its retries and dead letters.
 */

const logger = new Logger();

const Backfill = z.strictObject({
  backfill: z.strictObject({
    after: z.uuid().optional(),
    dryRun: z.boolean().optional(),
    retryRefused: z.boolean().optional(),
  }),
});

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}`);
  return value;
}

let shared:
  | { deps: Omit<EmbedDeps, 'remainingMs' | 'continueTranscripts'>; lambda: LambdaClient }
  | undefined;

/** The rows it writes: `CDL_EMBEDDING_MODEL`, Nova MME at 3,072-d unless it names another. */
function embeddingModel() {
  const key = process.env[EVENTS_ENV.embeddingModel] ?? NOVA_MME.key;
  const model = novaMmeModel(key);
  if (model === undefined) throw new Error(`Unknown ${EVENTS_ENV.embeddingModel} ${key}`);
  return model;
}

/** The transcript windows' rows: `CDL_TRANSCRIPT_EMBEDDING_MODEL` (`nova-mme-1024`), if set. */
function transcriptModel() {
  const key = process.env[EVENTS_ENV.transcriptEmbeddingModel];
  if (key === undefined || key === '') return undefined;
  const model = novaMmeModel(key);
  if (model === undefined) {
    throw new Error(`Unknown ${EVENTS_ENV.transcriptEmbeddingModel} ${key}`);
  }
  return model;
}

function embedDeps() {
  if (shared !== undefined) return shared;
  const region = requiredEnv('AWS_REGION');
  const model = embeddingModel();
  const textModel = transcriptModel();
  const lambda = new LambdaClient({});
  const bedrock = new BedrockRuntimeClient({ maxAttempts: 4 });
  shared = {
    lambda,
    deps: {
      db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 45_000 }),
      images: iiifImageSource({
        functionUrl: functionUrlOf(lambda, requiredEnv(EVENTS_ENV.iiifFunction)),
        region,
        credentials: defaultProvider(),
      }),
      embedder: novaImageEmbedder(bedrock, model),
      ...(textModel === undefined
        ? {}
        : {
            texts: novaTextEmbedder(bedrock, {
              modelId: TRANSCRIPT_NOVA_MME.modelId,
              key: textModel.key,
              dimension: textModel.dimension,
            }),
          }),
      logger,
    },
  };
  return shared;
}

let sqs: SQSClient | undefined;

/** Leaves the rest of some transcripts on the embedder's queue (`CDL_EMBEDDER_QUEUE_URL`). */
async function continueTranscripts(ids: readonly string[]): Promise<void> {
  sqs ??= new SQSClient({});
  const queueUrl = requiredEnv(EVENTS_ENV.embedderQueue);
  for (const id of ids) {
    await sqs.send(
      new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: transcriptContinuationBody(id) }),
    );
  }
}

export async function handler(
  event: unknown,
  context: Pick<Context, 'getRemainingTimeInMillis' | 'functionName'>,
): Promise<SQSBatchResponse | (BackfillOutcome & { counts: unknown })> {
  logger.resetKeys();
  const shared = embedDeps();
  const { lambda } = shared;
  const deps: EmbedDeps = {
    ...shared.deps,
    remainingMs: () => context.getRemainingTimeInMillis(),
    continueTranscripts,
  };
  const backfill = Backfill.safeParse(event);
  if (!backfill.success) return handleEmbedEvents(deps, event as SQSEvent);

  const request = backfill.data.backfill;
  const outcome = await backfillImages(
    { ...deps, remainingMs: () => context.getRemainingTimeInMillis() },
    request,
  );
  const counts = await imageEmbeddingCounts(deps.db, deps.embedder.model);
  logger.info('Image backfill leg', { ...outcome, counts });
  if (outcome.next !== undefined) {
    await lambda.send(
      new InvokeCommand({
        FunctionName: context.functionName,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(
          JSON.stringify({ backfill: { ...request, after: outcome.next } }),
        ),
      }),
    );
  }
  return { ...outcome, counts };
}
