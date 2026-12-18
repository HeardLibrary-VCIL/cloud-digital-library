import { describe, expect, it } from 'vitest';
import { rebuildAll, rebuildInvocation, type RebuildProgress } from './search-rebuild.js';

describe('npm run search:rebuild', () => {
  it("asks the stage's migrator to rebuild documents only", () => {
    expect(rebuildInvocation('demo')).toEqual({
      FunctionName: 'cdl-demo-migrator',
      InvocationType: 'RequestResponse',
      Payload: '{"rebuild":"documents"}',
    });
  });

  it('calls until no document is left', async () => {
    const answers: RebuildProgress[] = [
      { rebuilt: 300_000, remaining: 200_000, elapsedMs: 180_000 },
      { rebuilt: 200_000, remaining: 0, elapsedMs: 120_000 },
    ];
    const seen: number[] = [];
    const total = await rebuildAll(
      () => Promise.resolve(answers.shift() ?? { rebuilt: 0, remaining: 0, elapsedMs: 0 }),
      (_progress, sum) => seen.push(sum),
    );
    expect(total).toBe(500_000);
    expect(seen).toEqual([300_000, 500_000]);
  });

  it('stops when a call rebuilds nothing but documents are left', async () => {
    await expect(
      rebuildAll(
        () => Promise.resolve({ rebuilt: 0, remaining: 5, elapsedMs: 1 }),
        () => undefined,
      ),
    ).rejects.toThrow('5 documents left');
  });
});
