import { Logger } from '@aws-lambda-powertools/logger';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createDataApiDatabase, dataApiConfigFromEnv } from '@cdl/db';
import type { Context, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { continuationBody, handleCascadeMessages, type CascadeDeps } from '../cascade.js';
import { EVENTS_ENV } from '../layout.js';
import { relayNudgeFromEnv } from '../nudge.js';

/**
 * The collection-cascade Lambda (S11b, ADR 0042), on SQS batches of `collection.changed` events
 * from the stage bus and of its own continuation messages (partial batch responses).
 */

const logger = new Logger();

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}`);
  return value;
}

let shared: Omit<CascadeDeps, 'remainingMs'> | undefined;

function cascadeDeps(): Omit<CascadeDeps, 'remainingMs'> {
  if (shared !== undefined) return shared;
  const sqs = new SQSClient({});
  const queueUrl = requiredEnv(EVENTS_ENV.cascadeQueue);
  shared = {
    // A paused writer takes 15-30 s to resume.
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 45_000 }),
    nudge: relayNudgeFromEnv(() => new LambdaClient({}), logger),
    continueLater: async (job) => {
      await sqs.send(
        new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: continuationBody(job) }),
      );
    },
    logger,
  };
  return shared;
}

export async function handler(
  event: SQSEvent,
  context: Pick<Context, 'getRemainingTimeInMillis'>,
): Promise<SQSBatchResponse> {
  logger.resetKeys();
  return handleCascadeMessages(
    { ...cascadeDeps(), remainingMs: () => context.getRemainingTimeInMillis() },
    event,
  );
}
