import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleCollect } from '../process/av-handler.js';
import { logger, processDeps, withKeys } from './deps.js';

/**
 * The ingest-media-collect Lambda (S16b): records a finished MediaConvert job's stream and
 * caption track and lists its frame captures.
 */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleCollect(
      {
        ...processDeps(),
        ingestBucket: requiredEnv(INGEST_ENV.bucket),
        mediaBucket: requiredEnv(INGEST_ENV.mediaBucket),
        derivativesBucket: requiredEnv(INGEST_ENV.derivativesBucket),
        logger,
      },
      event,
    ),
  );
