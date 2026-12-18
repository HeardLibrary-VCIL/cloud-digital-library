import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ALL_PUBLIC_API_PATHS,
  cloudFrontInvalidator,
  handleInvalidationEvents,
  invalidationPaths,
  invalidationReference,
  MAX_INVALIDATION_PATHS,
  stalePaths,
  type ChangeEvent,
  type Invalidator,
} from '../src/index.js';
import { silentLogger } from './fixtures.js';

/** The CloudFront invalidator (S11b, ADR 0042): bus changes to the paths they made stale. */

const W = '0190a000-0000-7000-8000-000000000001';
const W2 = '0190a000-0000-7000-8000-000000000002';
const C = '0190a000-0000-7000-9000-000000000001';

const work = (change: string, extra: Partial<ChangeEvent> = {}): ChangeEvent => ({
  detailType: 'work.changed',
  id: W,
  change,
  outboxId: 1,
  ...extra,
});
const collection = (change: string, extra: Partial<ChangeEvent> = {}): ChangeEvent => ({
  detailType: 'collection.changed',
  id: C,
  change,
  outboxId: 2,
  ...extra,
});

describe('stalePaths', () => {
  it('a work edit: its read and manifest, and the IIIF collections when its listing changed', () => {
    expect(stalePaths(work('updated', { fields: ['mods'] }))).toEqual([
      `/api/v1/works/${W}`,
      `/api/v1/iiif/manifests/${W}`,
      '/api/v1/iiif/collections/*',
    ]);
    expect(stalePaths(work('updated', { fields: ['behavior', 'workType'] }))).toEqual([
      `/api/v1/works/${W}`,
      `/api/v1/iiif/manifests/${W}`,
    ]);
    for (const event of [
      work('deleted'),
      work('updated'),
      work('updated', { fields: ['published'] }),
      work('updated', { fields: ['fileSetOrder'] }),
    ]) {
      expect(stalePaths(event)).toContain('/api/v1/iiif/collections/*');
    }
  });

  it('a rebuilt document: its read, its manifest (partOf) and search', () => {
    expect(stalePaths(work('document-rebuilt'))).toEqual([
      `/api/v1/works/${W}`,
      `/api/v1/iiif/manifests/${W}`,
      '/api/v1/search*',
    ]);
  });

  it('new works and file sets invalidate nothing', () => {
    expect(stalePaths(work('created'))).toEqual([]);
    expect(stalePaths(work('file-set-added', { fileSetId: W2 } as never))).toEqual([]);
    expect(stalePaths(collection('created'))).toEqual([]);
  });

  it('a collection edit: the collection reads and its IIIF collection', () => {
    expect(stalePaths(collection('deleted'))).toEqual([
      '/api/v1/collections*',
      `/api/v1/iiif/collections/${C}`,
      // Its former members cannot be named any more.
      '/api/v1/works/*',
      '/api/v1/iiif/manifests/*',
      '/api/v1/search*',
    ]);
    for (const change of ['updated', 'member-moved']) {
      expect(stalePaths(collection(change))).toEqual([
        '/api/v1/collections*',
        `/api/v1/iiif/collections/${C}`,
      ]);
    }
    for (const change of ['member-added', 'member-removed']) {
      expect(stalePaths(collection(change, { workId: W }))).toEqual([
        '/api/v1/collections*',
        `/api/v1/iiif/collections/${C}`,
        `/api/v1/works/${W}`,
        `/api/v1/iiif/manifests/${W}`,
      ]);
    }
  });
});

describe('invalidationPaths', () => {
  it('merges a batch into sorted unique paths', () => {
    expect(
      invalidationPaths([work('document-rebuilt'), work('document-rebuilt', { id: W2 })]),
    ).toEqual([
      `/api/v1/iiif/manifests/${W}`,
      `/api/v1/iiif/manifests/${W2}`,
      '/api/v1/search*',
      `/api/v1/works/${W}`,
      `/api/v1/works/${W2}`,
    ]);
    expect(invalidationPaths([work('created')])).toEqual([]);
  });

  it('a rename and its cascade: search and every member manifest, within the cap', () => {
    const members = [W, W2].map((id, i) =>
      work('document-rebuilt', { id, outboxId: 10 + i, collectionId: C } as never),
    );
    const paths = invalidationPaths([collection('updated', { fields: ['title'] }), ...members]);
    expect(paths).toContain('/api/v1/search*');
    expect(paths).toContain(`/api/v1/iiif/collections/${C}`);
    expect(paths).toContain(`/api/v1/iiif/manifests/${W2}`);
  });

  it('past the cap, one wildcard over the whole Public API', () => {
    const many = Array.from({ length: MAX_INVALIDATION_PATHS }, (_, i) =>
      work('document-rebuilt', { id: `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}` }),
    );
    expect(invalidationPaths(many)).toEqual([ALL_PUBLIC_API_PATHS]);
    expect(ALL_PUBLIC_API_PATHS).toBe('/api/v1/*');
  });
});

describe('invalidationReference', () => {
  it('is the same for the same events in any order, and differs otherwise', () => {
    const a = work('updated', { outboxId: 7 });
    const b = collection('updated', { outboxId: 9 });
    expect(invalidationReference([a, b])).toBe(invalidationReference([b, a, a]));
    expect(invalidationReference([a])).not.toBe(invalidationReference([b]));
    expect(invalidationReference([a])).toMatch(/^cdl-[0-9a-f]{32}$/);
  });
});

function message(detailType: string, detail: Record<string, unknown>, messageId: string) {
  return {
    messageId,
    body: JSON.stringify({ version: '0', source: 'cdl.db', 'detail-type': detailType, detail }),
  };
}

describe('handleInvalidationEvents', () => {
  function recording(fail = false) {
    const calls: { paths: readonly string[]; reference: string }[] = [];
    const invalidate: Invalidator = (paths, reference) => {
      calls.push({ paths, reference });
      return fail ? Promise.reject(new Error('TooManyInvalidationsInProgress')) : Promise.resolve();
    };
    return { calls, invalidate };
  }

  it('sends one invalidation for the batch and ignores what it cannot read', async () => {
    const r = recording();
    const result = await handleInvalidationEvents(
      { invalidate: r.invalidate, logger: silentLogger },
      {
        Records: [
          message('work.changed', { id: W, change: 'updated', outboxId: 3, fields: ['mods'] }, 'a'),
          message(
            'collection.changed',
            { id: C, change: 'member-added', outboxId: 4, workId: W2 },
            'b',
          ),
          { messageId: 'junk', body: '{' },
        ] as never,
      },
    );
    expect(result.batchItemFailures).toEqual([]);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.paths).toEqual([
      '/api/v1/collections*',
      // Covered by the wildcard the work's edit needs.
      '/api/v1/iiif/collections/*',
      `/api/v1/iiif/manifests/${W}`,
      `/api/v1/iiif/manifests/${W2}`,
      `/api/v1/works/${W}`,
      `/api/v1/works/${W2}`,
    ]);
  });

  it('sends nothing when nothing public went stale', async () => {
    const r = recording();
    await handleInvalidationEvents(
      { invalidate: r.invalidate, logger: silentLogger },
      {
        Records: [message('work.changed', { id: W, change: 'created', outboxId: 5 }, 'a')] as never,
      },
    );
    expect(r.calls).toEqual([]);
  });

  it('reports the whole batch back when CloudFront refuses', async () => {
    const r = recording(true);
    const result = await handleInvalidationEvents(
      { invalidate: r.invalidate, logger: silentLogger },
      {
        Records: [
          message('work.changed', { id: W, change: 'deleted', outboxId: 6 }, 'a'),
          message('work.changed', { id: W2, change: 'deleted', outboxId: 7 }, 'b'),
        ] as never,
      },
    );
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'a' }, { itemIdentifier: 'b' }]);
  });
});

describe('cloudFrontInvalidator', () => {
  const cloudFront = mockClient(CloudFrontClient);
  beforeEach(() => cloudFront.reset());

  it('creates an invalidation on the distribution with the paths and reference', async () => {
    cloudFront.on(CreateInvalidationCommand).resolves({ Invalidation: { Id: 'I1' } as never });
    await cloudFrontInvalidator(new CloudFrontClient({}), 'E123')(['/api/v1/search*'], 'cdl-x');
    expect(cloudFront.commandCalls(CreateInvalidationCommand)[0]?.args[0].input).toEqual({
      DistributionId: 'E123',
      InvalidationBatch: {
        CallerReference: 'cdl-x',
        Paths: { Quantity: 1, Items: ['/api/v1/search*'] },
      },
    });
  });

  const named = (name: string) => Object.assign(new Error(name), { name });

  it('treats a reference already used as done, and rethrows anything else', async () => {
    const invalidate = cloudFrontInvalidator(new CloudFrontClient({}), 'E123', () =>
      Promise.resolve(),
    );
    cloudFront.on(CreateInvalidationCommand).rejects(named('InvalidationBatchAlreadyExists'));
    await expect(invalidate(['/api/v1/*'], 'cdl-x')).resolves.toBeUndefined();
    cloudFront.on(CreateInvalidationCommand).rejects(named('AccessDenied'));
    await expect(invalidate(['/api/v1/*'], 'cdl-x')).rejects.toThrow('AccessDenied');
    expect(cloudFront.commandCalls(CreateInvalidationCommand)).toHaveLength(2);
  });

  it('waits out too many invalidations in progress, three times at most', async () => {
    const waits: number[] = [];
    const invalidate = cloudFrontInvalidator(new CloudFrontClient({}), 'E123', (ms) => {
      waits.push(ms);
      return Promise.resolve();
    });
    cloudFront
      .on(CreateInvalidationCommand)
      .rejectsOnce(named('TooManyInvalidationsInProgress'))
      .resolves({});
    await invalidate(['/api/v1/*'], 'cdl-x');
    expect(waits).toEqual([2_000]);

    cloudFront.reset();
    waits.length = 0;
    cloudFront.on(CreateInvalidationCommand).rejects(named('TooManyInvalidationsInProgress'));
    await expect(invalidate(['/api/v1/*'], 'cdl-x')).rejects.toThrow('TooMany');
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    expect(cloudFront.commandCalls(CreateInvalidationCommand)).toHaveLength(4);
  });
});
