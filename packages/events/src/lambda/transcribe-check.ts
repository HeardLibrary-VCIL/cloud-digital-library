import { Logger } from '@aws-lambda-powertools/logger';
import { createDataApiDatabase, dataApiConfigFromEnv } from '@cdl/db';
import { TRANSCRIBE_DEFAULT_LANGUAGE, TRANSCRIBE_ENV } from '../layout.js';
import { checkFileSet, type CheckDeps, type CheckResult } from '../transcribe/check.js';

/**
 * TranscribeFileSet's Check function (S2): the workflow's input (its `file-set-added` event, or
 * a direct request) in, the job to start or the reason there is none out.
 */

const logger = new Logger();

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing environment variable ${name}`);
  return value;
}

let shared: CheckDeps | undefined;

function checkDeps(): CheckDeps {
  shared ??= {
    // A paused writer takes 15-30 s to resume.
    db: createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 45_000 }),
    config: {
      jobPrefix: requiredEnv(TRANSCRIBE_ENV.jobPrefix),
      language: process.env[TRANSCRIBE_ENV.language] ?? TRANSCRIBE_DEFAULT_LANGUAGE,
      mastersBucket: requiredEnv(TRANSCRIBE_ENV.mastersBucket),
      transcriptsBucket: requiredEnv(TRANSCRIBE_ENV.transcriptsBucket),
    },
    logger,
  };
  return shared;
}

export async function handler(event: { readonly input: unknown }): Promise<CheckResult> {
  logger.resetKeys();
  return checkFileSet(checkDeps(), event.input);
}
