import type { Logger } from '@aws-lambda-powertools/logger';
import {
  beginStep,
  completeStep,
  failStep,
  FOREIGN_KEY_VIOLATION,
  postgresErrorOf,
  type Database,
  type FileSetStepName,
  type StepResult,
} from '@cdl/db';
import { PermanentError } from './errors.js';

/** A step that does not apply to this file set, with the output later steps read instead. */
export class Skipped<T extends Record<string, unknown>> {
  constructor(readonly output: T) {}
}

export const skipped = <T extends Record<string, unknown>>(output: T) => new Skipped(output);

/**
 * Runs one step of a file set at most once to success (build plan §6.4: `file_set_steps`
 * idempotency, Meadow's action states). A step that already succeeded or was skipped returns
 * its recorded output without running; otherwise the attempt is recorded, run, and its result
 * or error stored. `run` returns `skipped(output)` to record that the step did not apply.
 */
export async function runStep<T extends Record<string, unknown>>(
  db: Database,
  fileSetId: string,
  step: FileSetStepName,
  run: () => Promise<T | Skipped<T>>,
  logger?: Logger,
): Promise<{ readonly status: StepResult['status']; readonly output: T }> {
  let begun;
  try {
    begun = await beginStep(db, fileSetId, step);
  } catch (error) {
    if (postgresErrorOf(error)?.code === FOREIGN_KEY_VIOLATION) {
      throw new PermanentError('record-gone', `File set ${fileSetId} was deleted`);
    }
    throw error;
  }
  if ('done' in begun) {
    logger?.info('Step already done', { step, status: begun.done.status });
    return { status: begun.done.status, output: begun.done.output as T };
  }
  logger?.info('Step started', { step, attempt: begun.attempt });
  let output: T | Skipped<T>;
  try {
    output = await run();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    await failStep(db, fileSetId, step, { name: failure.name, message: failure.message });
    throw error;
  }
  const result: StepResult =
    output instanceof Skipped
      ? { status: 'skipped', output: output.output }
      : { status: 'succeeded', output };
  await completeStep(db, fileSetId, step, result);
  return { status: result.status, output: result.output as T };
}
