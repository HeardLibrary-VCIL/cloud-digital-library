import { Logger } from '@aws-lambda-powertools/logger';
import { S3Client } from '@aws-sdk/client-s3';
import { createDataApiDatabase, dataApiConfigFromEnv, type Database } from '@cdl/db';
import { s3ObjectStore, type ObjectStore } from '../process/objects.js';

/**
 * What every IngestBatch function builds once per execution environment (ADR 0025): a Powertools
 * logger, the Data API database (retrying while a paused writer resumes; the steps have minutes)
 * and the S3 object store.
 */

export const logger = new Logger();

let shared: { db: Database; store: ObjectStore } | undefined;

export function processDeps(): { readonly db: Database; readonly store: ObjectStore } {
  shared ??= {
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 90_000 }),
    store: s3ObjectStore(new S3Client({})),
  };
  return shared;
}

/** Runs a handler body with a fresh set of per-invocation log keys. */
export async function withKeys<T>(run: () => Promise<T>): Promise<T> {
  logger.resetKeys();
  return run();
}
