import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handleExif } from '../process/exif-handler.js';
import { logger, processDeps, withKeys } from './deps.js';

/** The ingest-exif Lambda: Meadow's TIFF/EXIF tags, by ranged reads (ADR 0025). */
export const handler = (event: unknown) =>
  withKeys(() =>
    handleExif({ ...processDeps(), ingestBucket: requiredEnv(INGEST_ENV.bucket), logger }, event),
  );
