import { Logger } from '@aws-lambda-powertools/logger';
import { S3Client } from '@aws-sdk/client-s3';
import { createDataApiDatabase, dataApiConfigFromEnv, type Database, type WorkType } from '@cdl/db';
import { z } from 'zod';
import { INGEST_ENV, requiredEnv } from '../layout.js';
import { ingestibleWorkTypes } from '../media.js';
import { s3BatchStorage, type BatchStorage } from '../storage.js';
import { validateBatch, type ValidationResult } from '../validate.js';

/**
 * The ingest-validate Lambda (build plan §6.4), invoked asynchronously by the Admin API's
 * `POST /batches/{id}:validate` with `{ batchId, version }`. Processing (ADR 0025) does not
 * validate again: every step reads the uploads at the ETags recorded here.
 */

const logger = new Logger();

const Request = z.strictObject({ batchId: z.uuid(), version: z.int().min(1) });

let deps:
  { db: Database; storage: BatchStorage; ingestibleWorkTypes: readonly WorkType[] } | undefined;

export async function handler(event: unknown): Promise<ValidationResult> {
  const request = Request.parse(event);
  logger.appendKeys({ batchId: request.batchId });
  deps ??= {
    // A paused writer takes 15-30 s to resume; the function has five minutes.
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 90_000 }),
    storage: s3BatchStorage(new S3Client({}), requiredEnv(INGEST_ENV.bucket)),
    ingestibleWorkTypes: ingestibleWorkTypes(process.env[INGEST_ENV.ingestibleWorkTypes]),
  };
  return validateBatch({ ...deps, logger }, request);
}
