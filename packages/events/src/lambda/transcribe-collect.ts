import { Logger } from '@aws-lambda-powertools/logger';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createDataApiDatabase, dataApiConfigFromEnv } from '@cdl/db';
import { relayNudgeFromEnv } from '../nudge.js';
import { collectTranscript, type CollectDeps, type CollectResult } from '../transcribe/collect.js';

/**
 * TranscribeFileSet's Collect function (S2): stores a finished job's transcript and windows, or
 * its failure, and nudges the outbox relay.
 */

const logger = new Logger();

let shared: CollectDeps | undefined;

function collectDeps(): CollectDeps {
  if (shared !== undefined) return shared;
  const s3 = new S3Client({});
  shared = {
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 45_000 }),
    readObject: async (bucket, key) => {
      const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const text = await response.Body?.transformToString('utf8');
      if (text === undefined) throw new Error(`s3://${bucket}/${key} has no body`);
      return text;
    },
    nudge: relayNudgeFromEnv(() => new LambdaClient({}), logger),
    logger,
  };
  return shared;
}

export async function handler(event: unknown): Promise<CollectResult> {
  logger.resetKeys();
  return collectTranscript(collectDeps(), event);
}
