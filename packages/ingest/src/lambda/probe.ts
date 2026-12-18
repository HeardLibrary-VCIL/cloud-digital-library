import { MediaConvertClient } from '@aws-sdk/client-mediaconvert';
import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleProbe } from '../process/av-handler.js';
import { mediaConvertProber } from '../process/av/prober.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-probe Lambda (S16b): MediaConvert Probe of a video or audio master, and its job. */
const prober = mediaConvertProber(new MediaConvertClient({}));

export const handler = (event: unknown) =>
  withKeys(() =>
    handleProbe(
      {
        db: processDeps().db,
        prober,
        mastersBucket: requiredEnv(INGEST_ENV.mastersBucket),
        mediaBucket: requiredEnv(INGEST_ENV.mediaBucket),
        derivativesBucket: requiredEnv(INGEST_ENV.derivativesBucket),
        stage: requiredEnv(INGEST_ENV.stage),
        logger,
      },
      event,
    ),
  );
