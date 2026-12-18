import { Logger } from '@aws-lambda-powertools/logger';
import { createDataApiDatabase, dataApiConfigFromEnv } from '@cdl/db';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { handleBrowseFacetEvents, type BrowseFacetsDeps } from '../browse-facets.js';

/**
 * The browse-facets refresher Lambda (ADR 0046), on SQS batches of work and collection changes
 * from the stage bus (partial batch responses), or invoked by hand with `{}` to refresh now.
 */

const logger = new Logger();

let deps: BrowseFacetsDeps | undefined;

export async function handler(event: Partial<SQSEvent>): Promise<SQSBatchResponse> {
  logger.resetKeys();
  // A paused writer takes 15-30 s to resume.
  deps ??= { db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 45_000 }), logger };
  return handleBrowseFacetEvents(deps, event);
}
