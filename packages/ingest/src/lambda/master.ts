import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleMaster } from '../process/handlers.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-master Lambda: verified server-side copy into the masters bucket (ADR 0025). */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleMaster(
      {
        ...processDeps(),
        ingestBucket: requiredEnv(INGEST_ENV.bucket),
        mastersBucket: requiredEnv(INGEST_ENV.mastersBucket),
        logger,
      },
      event,
    ),
  );
