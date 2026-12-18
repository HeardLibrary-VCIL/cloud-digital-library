import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleDigest } from '../process/handlers.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-digest Lambda: full-object SHA-256 and MD5 of the upload (ADR 0025). */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleDigest({ ...processDeps(), ingestBucket: requiredEnv(INGEST_ENV.bucket), logger }, event),
  );
