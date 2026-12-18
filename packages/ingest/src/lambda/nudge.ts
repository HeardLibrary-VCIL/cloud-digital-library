import { LambdaClient } from '@aws-sdk/client-lambda';
import { relayNudgeFromEnv } from '@cdl/events/nudge';
import { logger } from './deps.js';

/**
 * Starts the outbox relay after a step committed outbox rows (the batch's new works, a finished
 * file set's `file-set-added`), so the content embedder hears of new images within seconds
 * (S11a, ADR 0039). A no-op when `CDL_OUTBOX_RELAY_FUNCTION` is not set. Only the batch and
 * finalize steps import it, so no other step's bundle carries the Lambda client.
 */
export const nudgeRelay = relayNudgeFromEnv(() => new LambdaClient({}), logger);
