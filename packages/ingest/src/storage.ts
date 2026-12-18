import { GetObjectCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';

/** An object in the ingest bucket as validation sees it. */
export interface StoredObject {
  readonly key: string;
  readonly size: number;
  /** The S3 ETag, quoted as S3 returns it. */
  readonly etag: string;
}

/**
 * What the validator reads from the ingest bucket. The S3 implementation is used in Lambda;
 * tests use `memoryBatchStorage`.
 */
export interface BatchStorage {
  /** The object at `key`, or `undefined` if there is none. */
  stat(key: string): Promise<StoredObject | undefined>;
  read(key: string): Promise<Uint8Array>;
  /** The first `length` bytes of a non-empty object (all of it, if shorter). */
  readStart(key: string, length: number): Promise<Uint8Array>;
  /** Every object whose key starts with `prefix`. */
  list(prefix: string): Promise<StoredObject[]>;
}

export function s3BatchStorage(client: S3Client, bucket: string): BatchStorage {
  const get = async (key: string, range?: string) => {
    const response = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, ...(range ? { Range: range } : {}) }),
    );
    if (response.Body === undefined) throw new Error(`s3://${bucket}/${key} has no body`);
    return response.Body.transformToByteArray();
  };
  return {
    // A listing rather than HeadObject: the role's s3:ListBucket is conditioned on s3:prefix,
    // which HeadObject does not carry, so S3 would answer a missing key with 403, not 404.
    async stat(key) {
      const page = await client.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }),
      );
      const object = page.Contents?.[0];
      return object?.Key === key
        ? { key, size: object.Size ?? 0, etag: object.ETag ?? '' }
        : undefined;
    },
    read: (key) => get(key),
    readStart: (key, length) => get(key, `bytes=0-${length - 1}`),
    async list(prefix) {
      const objects: StoredObject[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const object of page.Contents ?? []) {
          if (object.Key === undefined) continue;
          objects.push({ key: object.Key, size: object.Size ?? 0, etag: object.ETag ?? '' });
        }
        token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
      return objects;
    },
  };
}

/** An in-memory bucket for tests: key -> content. ETags are deterministic per content. */
export function memoryBatchStorage(objects: Map<string, Uint8Array>): BatchStorage {
  const describe = (key: string, body: Uint8Array): StoredObject => ({
    key,
    size: body.byteLength,
    etag: `"${body.byteLength.toString(16)}-${[...body.slice(0, 8)].join('')}"`,
  });
  const body = (key: string) => {
    const found = objects.get(key);
    if (found === undefined) throw new Error(`NoSuchKey: ${key}`);
    return found;
  };
  return {
    stat: (key) => {
      const found = objects.get(key);
      return Promise.resolve(found !== undefined ? describe(key, found) : undefined);
    },
    read: (key) => Promise.resolve(body(key)),
    readStart: (key, length) => Promise.resolve(body(key).slice(0, length)),
    list: (prefix) =>
      Promise.resolve(
        [...objects.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, content]) => describe(key, content)),
      ),
  };
}
