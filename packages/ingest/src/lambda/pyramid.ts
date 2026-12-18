import { tmpdir } from 'node:os';
import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handlePyramid } from '../process/pyramid-handler.js';
import { PYRAMID_MAX_INPUT_PIXELS } from '../process/pyramid.js';
import { logger, processDeps, withKeys } from './deps.js';

/**
 * The ingest-pyramid Lambda (ADR 0026): master → tiled pyramid TIFF through /tmp. The input
 * limit can be lowered or raised per stage with CDL_PYRAMID_MAX_PIXELS.
 */
export const handler = (event: unknown) =>
  withKeys(() =>
    handlePyramid(
      {
        ...processDeps(),
        mastersBucket: requiredEnv(INGEST_ENV.mastersBucket),
        derivativesBucket: requiredEnv(INGEST_ENV.derivativesBucket),
        limits: {
          maxInputPixels: Number(process.env['CDL_PYRAMID_MAX_PIXELS'] ?? PYRAMID_MAX_INPUT_PIXELS),
        },
        tmpDir: tmpdir(),
        logger,
      },
      event,
    ),
  );
