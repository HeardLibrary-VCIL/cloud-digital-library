import { describe, expect, it } from 'vitest';
import { backfillInvocation, parseBackfillArgs } from './embed-backfill.js';

describe('npm run embed:backfill', () => {
  it('queues a backfill on the stage content embedder', () => {
    expect(backfillInvocation(parseBackfillArgs(['--stage', 'demo']))).toEqual({
      FunctionName: 'cdl-demo-content-embedder',
      InvocationType: 'Event',
      Payload: '{"backfill":{}}',
    });
  });

  it('waits for a dry run and passes retry-refused through', () => {
    expect(
      backfillInvocation(parseBackfillArgs(['--stage', 'dev-mz', '--dry-run', '--retry-refused'])),
    ).toEqual({
      FunctionName: 'cdl-dev-mz-content-embedder',
      InvocationType: 'RequestResponse',
      Payload: '{"backfill":{"dryRun":true,"retryRefused":true}}',
    });
  });

  it('refuses a missing or invalid stage', () => {
    expect(() => parseBackfillArgs([])).toThrow(/usage/);
    expect(() => parseBackfillArgs(['--stage', 'prod'])).toThrow(/usage/);
  });
});
