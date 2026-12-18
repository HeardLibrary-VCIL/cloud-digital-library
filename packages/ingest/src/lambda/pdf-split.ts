import { tmpdir } from 'node:os';
import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleSplit } from '../process/pdf/split.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-pdf-split Lambda (ADR 0034): page rows, the RenderPages items, the download copy. */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleSplit(
      {
        ...processDeps(),
        mastersBucket: requiredEnv(INGEST_ENV.mastersBucket),
        artifactsBucket: requiredEnv(INGEST_ENV.artifactsBucket),
        mediaBucket: requiredEnv(INGEST_ENV.mediaBucket),
        tmpDir: tmpdir(),
        logger,
      },
      event,
    ),
  );
