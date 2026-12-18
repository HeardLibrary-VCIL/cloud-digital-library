import { Logger } from '@aws-lambda-powertools/logger';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { createDataApiDatabase, dataApiConfigFromEnv, type Database } from '@cdl/db';
import type { Context } from 'aws-lambda';
import { z } from 'zod';
import { EVENTS_ENV } from '../layout.js';
import {
  cloudWatchBacklogReporter,
  eventBridgePublisher,
  relayOutbox,
  sweepOutbox,
  type RelayOutcome,
  type SweepOutcome,
} from '../relay.js';

/**
 * The outbox-relay Lambda (S11a, ADR 0039). Invoked asynchronously: by writers after they
 * commit (`{ nudge: true }`), by the daily schedule (`{ sweep: true }`) and by itself when a run
 * ran out of time with rows left (`{ continuation: true }`). A run with rejected entries fails
 * after settling them, so Lambda's own retries (about a minute apart) republish them.
 */

const logger = new Logger();

const Request = z
  .object({ sweep: z.boolean().optional(), nudge: z.boolean().optional() })
  .loose()
  .optional();

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}`);
  return value;
}

let deps:
  | { db: Database; events: EventBridgeClient; cloudWatch: CloudWatchClient; lambda: LambdaClient }
  | undefined;

export async function handler(
  event: unknown,
  context: Pick<Context, 'getRemainingTimeInMillis' | 'functionName'>,
): Promise<RelayOutcome & { sweep?: SweepOutcome }> {
  const request = Request.parse(event) ?? {};
  logger.resetKeys();
  deps ??= {
    // A paused writer takes 15-30 s to resume; the relay has a minute.
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 45_000 }),
    events: new EventBridgeClient({}),
    cloudWatch: new CloudWatchClient({}),
    lambda: new LambdaClient({}),
  };
  const sweep =
    request.sweep === true
      ? await sweepOutbox({
          db: deps.db,
          logger,
          report: cloudWatchBacklogReporter(deps.cloudWatch, requiredEnv(EVENTS_ENV.stage)),
        })
      : undefined;
  const outcome = await relayOutbox({
    db: deps.db,
    publish: eventBridgePublisher(deps.events, requiredEnv(EVENTS_ENV.eventBus)),
    logger,
    remainingMs: () => context.getRemainingTimeInMillis(),
  });
  logger.info('Outbox relayed', { ...outcome, trigger: request.sweep ? 'sweep' : 'nudge' });
  if (!outcome.drained) {
    await deps.lambda.send(
      new InvokeCommand({
        FunctionName: context.functionName,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(JSON.stringify({ continuation: true })),
      }),
    );
  }
  if (outcome.failed > 0) {
    throw new Error(`${outcome.failed} outbox events were rejected by the bus; retrying`);
  }
  return { ...outcome, ...(sweep ? { sweep } : {}) };
}
