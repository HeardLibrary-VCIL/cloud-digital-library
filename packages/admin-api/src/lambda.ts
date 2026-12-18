import { Logger } from '@aws-lambda-powertools/logger';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { SFNClient } from '@aws-sdk/client-sfn';
import { handle } from '@hono/aws-lambda';
import { createDataApiDatabase, dataApiConfigFromEnv } from '@cdl/db';
import { relayNudgeFromEnv } from '@cdl/events/nudge';
import { INGEST_ENV, requiredEnv } from '@cdl/ingest/layout';
import { METADATA_JOBS_ENV } from '@cdl/metadata-jobs/layout';
import { createAdminApi } from './app.js';
import { awsIngestPorts } from './ingest.js';
import { awsJobPorts } from './jobs.js';

/**
 * The admin-api Lambda (build plan §6.4): HTTP API payload v2 events from the JWT-authorized
 * `/api/admin/v1/*` routes. The Data API client retries while Aurora resumes for at most 20 s,
 * leaving room in the 29 s budget to answer 503 + Retry-After instead of timing out. Successful
 * writes nudge the outbox relay (`CDL_OUTBOX_RELAY_FUNCTION`, S11a).
 */
const logger = new Logger({ serviceName: 'admin-api' });

const app = createAdminApi({
  logger,
  // After a write commits, start the outbox relay so its event is on the bus within seconds.
  afterWrite: relayNudgeFromEnv(() => new LambdaClient({}), logger),
  database: () => createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 20_000 }),
  ingest: () =>
    awsIngestPorts({
      // Presigned URLs must not carry SDK-computed checksums of an empty body.
      s3: new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' }),
      lambda: new LambdaClient({}),
      sfn: new SFNClient({}),
      bucket: requiredEnv(INGEST_ENV.bucket),
      validatorFunction: requiredEnv(INGEST_ENV.validatorFunction),
      stateMachineArn: requiredEnv(INGEST_ENV.stateMachine),
    }),
  jobs: () =>
    awsJobPorts({
      s3: new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' }),
      lambda: new LambdaClient({}),
      ingestBucket: requiredEnv(METADATA_JOBS_ENV.ingestBucket),
      artifactsBucket: requiredEnv(METADATA_JOBS_ENV.artifactsBucket),
      jobsFunction: requiredEnv(METADATA_JOBS_ENV.jobsFunction),
    }),
});

export const handler = handle(app);
