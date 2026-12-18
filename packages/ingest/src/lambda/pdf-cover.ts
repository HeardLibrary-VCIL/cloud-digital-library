import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleCover } from '../process/pdf/cover.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-pdf-cover Lambda (ADR 0034): checks the pages and gives the file set its cover. */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleCover(
      {
        ...processDeps(),
        derivativesBucket: requiredEnv(INGEST_ENV.derivativesBucket),
        logger,
      },
      event,
    ),
  );
