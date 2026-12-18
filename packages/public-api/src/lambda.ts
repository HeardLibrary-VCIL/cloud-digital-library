import { Logger } from '@aws-lambda-powertools/logger';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { handle } from '@hono/aws-lambda';
import { createDataApiDatabase, dataApiConfigFromEnv } from '@cdl/db';
import { EVENTS_ENV, novaMmeModel } from '@cdl/events/layout';
import { novaQueryEmbedder } from '@cdl/events/nova';
import { createPublicApi } from './app.js';
import { queryVectors } from './query-vectors.js';
import { novaTranscriptQueryEmbedder } from './transcript-query-embedder.js';

/**
 * The public-api Lambda (build plan §6.4): HTTP API payload v2 events for `/api/v1/*`, mostly
 * through CloudFront. As in the Admin API, the Data API client retries while Aurora resumes for
 * at most 20 s, leaving room in the 29 s budget to answer 503 + Retry-After. Search matches images
 * too while `CDL_CONTENT_SEARCH` names the Nova MME rows, `nova-mme-3072` (S14b), at their
 * dimension, and transcript windows by meaning too, with a second `TEXT_RETRIEVAL` vector at
 * 1,024-d (the video demo plan §2.4). Bedrock is called once per new query and list, in
 * parallel, without SDK retries, inside the query-vector limits.
 */
const logger = new Logger({ serviceName: 'public-api' });

const app = createPublicApi({
  database: () => createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 20_000 }),
  queryVectors: () => {
    const key = process.env[EVENTS_ENV.contentSearch];
    if (key === undefined || key === '') return undefined;
    const model = novaMmeModel(key);
    if (model === undefined) {
      logger.warn('Unknown content search model; keyword search only', { key });
      return undefined;
    }
    const client = new BedrockRuntimeClient({ maxAttempts: 1 });
    return queryVectors({
      embedder: novaQueryEmbedder(client, model),
      transcriptEmbedder: novaTranscriptQueryEmbedder(client),
      logger,
    });
  },
  logger,
});

export const handler = handle(app);
