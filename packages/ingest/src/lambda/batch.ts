import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleBatch } from '../process/handlers.js';
import { logger, processDeps, withKeys } from './deps.js';
import { nudgeRelay } from './nudge.js';

/**
 * The ingest-batch Lambda: IngestBatch's start and finish actions (ADR 0025); the start creates
 * the batch's works, so both end with a relay nudge.
 */
export const handler = (event: unknown) =>
  withKeys(async () => {
    const result = await handleBatch(
      { ...processDeps(), artifactsBucket: requiredEnv(INGEST_ENV.artifactsBucket), logger },
      event,
    );
    await nudgeRelay();
    return result;
  });
