import type { Logger } from '@aws-lambda-powertools/logger';
import { InvokeCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import { EVENTS_ENV } from './layout.js';

/**
 * The commit nudge (S11a, ADR 0039): after a write commits, its writer starts the outbox relay
 * asynchronously so the change is on the bus within seconds. A lost nudge only delays the event
 * until the next nudge or the daily sweep, so failures are logged and never fail the write.
 */
export type Nudge = () => Promise<void>;

/** A nudge that does nothing: for writers with no relay configured (local runs, tests). */
export const NO_NUDGE: Nudge = () => Promise.resolve();

export function relayNudge(options: {
  readonly lambda: LambdaClient;
  readonly functionName: string;
  readonly logger?: Pick<Logger, 'warn'>;
}): Nudge {
  return async () => {
    try {
      await options.lambda.send(
        new InvokeCommand({
          FunctionName: options.functionName,
          InvocationType: 'Event',
          Payload: new TextEncoder().encode(JSON.stringify({ nudge: true })),
        }),
      );
    } catch (error) {
      options.logger?.warn('Outbox relay nudge failed; the next nudge or the sweep publishes', {
        error,
      });
    }
  };
}

/** The relay nudge named by `CDL_OUTBOX_RELAY_FUNCTION`, or `NO_NUDGE` when it is not set. */
export function relayNudgeFromEnv(
  lambda: () => LambdaClient,
  logger?: Pick<Logger, 'warn'>,
  env: NodeJS.ProcessEnv = process.env,
): Nudge {
  const functionName = env[EVENTS_ENV.relayFunction];
  if (functionName === undefined || functionName === '') return NO_NUDGE;
  let client: LambdaClient | undefined;
  return () => {
    client ??= lambda();
    return relayNudge({ lambda: client, functionName, ...(logger ? { logger } : {}) })();
  };
}
