import { Logger } from '@aws-lambda-powertools/logger';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import {
  cloudFrontInvalidator,
  handleInvalidationEvents,
  type InvalidateDeps,
} from '../invalidate.js';
import { EVENTS_ENV } from '../layout.js';

/**
 * The CloudFront-invalidator Lambda (S11b, ADR 0042), on SQS batches of work and collection
 * changes from the stage bus (partial batch responses). No database access.
 */

const logger = new Logger();

let deps: InvalidateDeps | undefined;

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  logger.resetKeys();
  if (deps === undefined) {
    const distributionId = process.env[EVENTS_ENV.distribution];
    if (distributionId === undefined || distributionId === '') {
      throw new Error(`Missing environment variable ${EVENTS_ENV.distribution}`);
    }
    // CloudFront's API is global; its endpoint is in us-east-1.
    deps = {
      invalidate: cloudFrontInvalidator(
        new CloudFrontClient({ region: 'us-east-1', maxAttempts: 5 }),
        distributionId,
      ),
      logger,
    };
  }
  return handleInvalidationEvents(deps, event);
}
