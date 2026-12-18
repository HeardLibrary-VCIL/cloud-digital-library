import { TextractClient } from '@aws-sdk/client-textract';
import { tmpdir } from 'node:os';
import { INGEST_ENV, requiredEnv } from '../layout.js';
import { handlePage } from '../process/pdf/page.js';
import { textractDetector } from '../process/pdf/text.js';
import { logger, processDeps, withKeys } from './deps.js';

/**
 * Textract allows 25 DetectDocumentText calls a second in the account; ten pages at a time of a
 * few stages stay below it, and the SDK's adaptive retries absorb a burst (ADR 0036).
 */
const detector = textractDetector(new TextractClient({ retryMode: 'adaptive', maxAttempts: 6 }));

/**
 * The ingest-pdf-page Lambda (ADR 0034, 0036): one page of a PDF → a pyramid TIFF through /tmp,
 * and its text; or one page of a multi-page TIFF (S16h, ADR 0037), with the pyramid step's input
 * limit, CDL_PYRAMID_MAX_PIXELS.
 */
export const handler = (event: unknown) =>
  withKeys(() =>
    handlePage(
      {
        ...processDeps(),
        mastersBucket: requiredEnv(INGEST_ENV.mastersBucket),
        derivativesBucket: requiredEnv(INGEST_ENV.derivativesBucket),
        maxInputPixels: Number(requiredEnv('CDL_PYRAMID_MAX_PIXELS')),
        tmpDir: tmpdir(),
        detector,
        logger,
      },
      event,
    ),
  );
