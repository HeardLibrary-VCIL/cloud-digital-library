import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleMime } from '../process/handlers.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-mime Lambda: ProcessFileSet's first step (ADR 0025). */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleMime({ ...processDeps(), ingestBucket: requiredEnv(INGEST_ENV.bucket), logger }, event),
  );
