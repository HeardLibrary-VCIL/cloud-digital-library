import { Logger } from '@aws-lambda-powertools/logger';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { createDataApiDatabase, dataApiConfigFromEnv, type Database } from '@cdl/db';
import { relayNudgeFromEnv } from '@cdl/events/nudge';
import type { Context } from 'aws-lambda';
import { z } from 'zod';
import { runExport, type ExportOutcome } from './export.js';
import { runImport, type ImportOutcome } from './import.js';
import { METADATA_JOBS_ENV } from './layout.js';
import { s3JobStorage, type JobStorage } from './storage.js';

/**
 * The metadata-jobs Lambda (build plan §6.4 "export/import jobs": 2 GB, 15 min), invoked
 * asynchronously by the Admin API with `{ kind, id, version }` after `POST /exports` and
 * `POST /metadata-imports/{id}/start` (ADR 0027). Failed invocations are not retried; they land
 * in the jobs dead-letter queue, and the export or import shows the failure.
 */

const logger = new Logger();
/** An import's updated works are outbox rows: the relay is nudged when it ends (S11a). */
const nudgeRelay = relayNudgeFromEnv(() => new LambdaClient({}), logger);

const Request = z.strictObject({
  kind: z.enum(['export', 'import']),
  id: z.uuid(),
  version: z.int().min(1),
});

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}`);
  return value;
}

let deps: { db: Database; storage: JobStorage } | undefined;

export async function handler(
  event: unknown,
  context: Pick<Context, 'getRemainingTimeInMillis'>,
): Promise<ExportOutcome | ImportOutcome> {
  const request = Request.parse(event);
  logger.resetKeys();
  logger.appendKeys({ job: request.kind, jobId: request.id });
  deps ??= {
    // A paused writer takes 15-30 s to resume; jobs have minutes.
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 90_000 }),
    storage: s3JobStorage(new S3Client({}), {
      ingest: requiredEnv(METADATA_JOBS_ENV.ingestBucket),
      artifacts: requiredEnv(METADATA_JOBS_ENV.artifactsBucket),
    }),
  };
  const jobDeps = { ...deps, logger, remainingMs: () => context.getRemainingTimeInMillis() };
  if (request.kind === 'export') return runExport(jobDeps, request);
  try {
    return await runImport(jobDeps, request);
  } finally {
    await nudgeRelay();
  }
}
