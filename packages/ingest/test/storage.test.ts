import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { s3BatchStorage } from '../src/storage.js';
import { handler } from '../src/lambda/validate.js';

const s3 = mockClient(S3Client);
const storage = s3BatchStorage(new S3Client({ region: 'us-east-1' }), 'bucket');
afterEach(() => {
  s3.reset();
});

/** The part of the SDK's streaming body the storage uses. */
const body = (text: string) =>
  ({ transformToByteArray: () => Promise.resolve(new TextEncoder().encode(text)) }) as never;

describe('s3BatchStorage', () => {
  it('stats an object by listing its exact key', async () => {
    s3.on(ListObjectsV2Command, { Prefix: 'here' }).resolves({
      Contents: [{ Key: 'here', Size: 5, ETag: '"abc"' }],
    });
    s3.on(ListObjectsV2Command, { Prefix: 'gone' }).resolves({});
    s3.on(ListObjectsV2Command, { Prefix: 'part' }).resolves({
      Contents: [{ Key: 'partial-match', Size: 1, ETag: '"x"' }],
    });
    expect(await storage.stat('here')).toEqual({ key: 'here', size: 5, etag: '"abc"' });
    expect(await storage.stat('gone')).toBeUndefined();
    expect(await storage.stat('part')).toBeUndefined();
    expect(s3.commandCalls(ListObjectsV2Command)[0]?.args[0].input).toMatchObject({
      MaxKeys: 1,
    });
  });

  it('rethrows S3 errors', async () => {
    s3.on(ListObjectsV2Command).rejects(new Error('AccessDenied'));
    await expect(storage.stat('x')).rejects.toThrow('AccessDenied');
  });

  it('reads whole objects and ranges', async () => {
    s3.on(GetObjectCommand, { Key: 'k' }).callsFake(() => ({ Body: body('hello') }));
    expect(new TextDecoder().decode(await storage.read('k'))).toBe('hello');
    await storage.readStart('k', 4100);
    expect(s3.commandCalls(GetObjectCommand).at(-1)?.args[0].input).toEqual({
      Bucket: 'bucket',
      Key: 'k',
      Range: 'bytes=0-4099',
    });
  });

  it('lists every page under a prefix', async () => {
    s3.on(ListObjectsV2Command, { ContinuationToken: undefined }).resolves({
      Contents: [{ Key: 'p/a', Size: 1, ETag: '"1"' }],
      IsTruncated: true,
      NextContinuationToken: 't2',
    });
    s3.on(ListObjectsV2Command, { ContinuationToken: 't2' }).resolves({
      Contents: [{ Key: 'p/b', Size: 2, ETag: '"2"' }],
      IsTruncated: false,
    });
    expect(await storage.list('p/')).toEqual([
      { key: 'p/a', size: 1, etag: '"1"' },
      { key: 'p/b', size: 2, etag: '"2"' },
    ]);
  });
});

describe('ingest-validate handler', () => {
  it.each([
    {},
    { batchId: 'not-a-uuid', version: 1 },
    { batchId: crypto.randomUUID(), version: 0 },
  ])('rejects malformed events before touching AWS: %o', async (event) => {
    await expect(handler(event)).rejects.toThrow();
    expect(s3.calls()).toHaveLength(0);
  });
});
