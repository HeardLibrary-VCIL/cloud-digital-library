import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleTiffSplit } from '../process/tiff/split.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-tiff-split Lambda (S16h, ADR 0037): the pages of a TIFF, from its directories. */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleTiffSplit(
      {
        ...processDeps(),
        mastersBucket: requiredEnv(INGEST_ENV.mastersBucket),
        artifactsBucket: requiredEnv(INGEST_ENV.artifactsBucket),
        logger,
      },
      event,
    ),
  );
