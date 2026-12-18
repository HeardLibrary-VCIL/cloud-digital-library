import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PermanentError } from './errors.js';

/**
 * The S3 operations of the processing steps (ADR 0025), behind an interface so the steps run
 * against `memoryObjectStore` in tests. Reads of an upload carry the ETag validation recorded
 * (`If-Match`), so a file replaced after validation fails with `file-changed` instead of
 * ingesting something nobody validated.
 */

export interface ObjectRef {
  readonly bucket: string;
  readonly key: string;
  /** Read only this version of the object (quoted, as S3 returns it). */
  readonly etag?: string;
  readonly versionId?: string;
}

export interface CopyResult {
  /** Version of the copy (the masters bucket is versioned). */
  readonly versionId: string | null;
  /** The copy's full-object SHA-256 as S3 computed it, lowercase hex. */
  readonly sha256: string | null;
}

export interface CopyOptions {
  readonly contentType: string;
  readonly metadata: Record<string, string>;
  /** `Content-Disposition` of the copy (a download copy's file name). */
  readonly contentDisposition?: string;
}

export interface ObjectStore {
  /** `length` bytes from the start of the object (fewer if it is shorter). */
  readStart(ref: ObjectRef, length: number): Promise<Uint8Array>;
  /** `length` bytes from `offset` (fewer at the end of the object). */
  readRange(ref: ObjectRef, offset: number, length: number): Promise<Uint8Array>;
  /** The whole object as a stream of chunks. */
  stream(ref: ObjectRef): Promise<AsyncIterable<Uint8Array>>;
  /** Writes the object to a local file. */
  download(ref: ObjectRef, path: string): Promise<void>;
  /** Server-side copy, asking S3 for a full-object SHA-256 of the copy. */
  copy(
    from: ObjectRef,
    to: { readonly bucket: string; readonly key: string },
    options: CopyOptions,
  ): Promise<CopyResult>;
  /** Uploads a local file. */
  upload(
    path: string,
    to: { readonly bucket: string; readonly key: string },
    options: { readonly contentType: string; readonly metadata: Record<string, string> },
  ): Promise<void>;
  /** Keys of the objects whose key starts with `prefix`, in key order. */
  list(bucket: string, prefix: string): Promise<string[]>;
  /** Writes a small object from memory (the batch's item manifest). */
  putText(
    to: { readonly bucket: string; readonly key: string },
    body: string,
    contentType: string,
  ): Promise<void>;
}

const describe = (ref: ObjectRef) => `s3://${ref.bucket}/${ref.key}`;

/** S3 errors that mean "not the object validation saw": gone, or a different ETag. */
function asFileChanged(error: unknown, ref: ObjectRef): unknown {
  if (!(error instanceof S3ServiceException)) return error;
  const status = error.$metadata.httpStatusCode;
  if (error.name === 'NoSuchKey' || error.name === 'NotFound' || status === 404) {
    return new PermanentError('file-changed', `${ref.key} no longer exists`);
  }
  if (error.name === 'PreconditionFailed' || status === 412) {
    return new PermanentError(
      'file-changed',
      `${ref.key} was replaced after the batch was validated (its ETag changed)`,
    );
  }
  return error;
}

function base64ToHex(value: string | undefined): string | null {
  return value !== undefined ? Buffer.from(value, 'base64').toString('hex') : null;
}

/** `bucket/key` for CopySource, each key segment URL-encoded as S3 expects. */
function copySource(ref: ObjectRef): string {
  const key = ref.key.split('/').map(encodeURIComponent).join('/');
  return `${ref.bucket}/${key}${ref.versionId !== undefined ? `?versionId=${encodeURIComponent(ref.versionId)}` : ''}`;
}

export function s3ObjectStore(client: S3Client): ObjectStore {
  const get = async (ref: ObjectRef, range?: string) => {
    try {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: ref.bucket,
          Key: ref.key,
          ...(ref.etag !== undefined ? { IfMatch: ref.etag } : {}),
          ...(ref.versionId !== undefined ? { VersionId: ref.versionId } : {}),
          ...(range !== undefined ? { Range: range } : {}),
        }),
      );
      if (response.Body === undefined) throw new Error(`${describe(ref)} has no body`);
      return response.Body;
    } catch (error) {
      throw asFileChanged(error, ref);
    }
  };
  const range = async (ref: ObjectRef, offset: number, length: number) => {
    if (length <= 0) return new Uint8Array();
    try {
      return await (
        await get(ref, `bytes=${offset}-${offset + length - 1}`)
      ).transformToByteArray();
    } catch (error) {
      // Asking for bytes past the end of the object.
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 416) {
        return new Uint8Array();
      }
      throw error;
    }
  };
  return {
    readStart: (ref, length) => range(ref, 0, length),
    readRange: range,
    async stream(ref) {
      return (await get(ref)) as unknown as Readable;
    },
    async download(ref, path) {
      const body = (await get(ref)) as unknown as Readable;
      await pipeline(body, createWriteStream(path));
    },
    async copy(from, to, options) {
      let result;
      try {
        result = await client.send(
          new CopyObjectCommand({
            Bucket: to.bucket,
            Key: to.key,
            CopySource: copySource(from),
            ...(from.etag !== undefined ? { CopySourceIfMatch: from.etag } : {}),
            ChecksumAlgorithm: 'SHA256',
            MetadataDirective: 'REPLACE',
            // Uploads carry no tags; not copying them needs no s3:GetObjectTagging.
            TaggingDirective: 'REPLACE',
            ContentType: options.contentType,
            ...(options.contentDisposition !== undefined
              ? { ContentDisposition: options.contentDisposition }
              : {}),
            Metadata: options.metadata,
          }),
        );
      } catch (error) {
        throw asFileChanged(error, from);
      }
      let sha256 = base64ToHex(result.CopyObjectResult?.ChecksumSHA256);
      const versionId = result.VersionId ?? null;
      if (sha256 === null) {
        const head = await client.send(
          new HeadObjectCommand({
            Bucket: to.bucket,
            Key: to.key,
            ...(versionId !== null ? { VersionId: versionId } : {}),
            ChecksumMode: 'ENABLED',
          }),
        );
        sha256 = head.ChecksumType === 'FULL_OBJECT' ? base64ToHex(head.ChecksumSHA256) : null;
      }
      return { versionId, sha256 };
    },
    async upload(path, to, options) {
      const { size } = await stat(path);
      await client.send(
        new PutObjectCommand({
          Bucket: to.bucket,
          Key: to.key,
          Body: createReadStream(path),
          ContentLength: size,
          ContentType: options.contentType,
          Metadata: options.metadata,
        }),
      );
    },
    async list(bucket, prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ...(token !== undefined ? { ContinuationToken: token } : {}),
          }),
        );
        keys.push(...(page.Contents ?? []).flatMap((o) => (o.Key !== undefined ? [o.Key] : [])));
        token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
      return keys.sort();
    },
    async putText(to, body, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: to.bucket,
          Key: to.key,
          Body: body,
          ContentType: contentType,
        }),
      );
    },
  };
}

/** An object held by `memoryObjectStore`. */
export interface MemoryObject {
  readonly body: Uint8Array;
  readonly etag: string;
  readonly versionId?: string;
  readonly contentType?: string;
  readonly contentDisposition?: string;
  readonly metadata?: Record<string, string>;
}

/** An in-memory store for tests, keyed `bucket/key`; ETags are MD5s of the content. */
export function memoryObjectStore(objects: Map<string, MemoryObject>): ObjectStore & {
  put(bucket: string, key: string, body: Uint8Array): MemoryObject;
} {
  let versions = 0;
  const put = (
    bucket: string,
    key: string,
    body: Uint8Array,
    extra: Partial<MemoryObject> = {},
  ): MemoryObject => {
    versions += 1;
    const object = {
      body,
      etag: `"${createHash('md5').update(body).digest('hex')}"`,
      versionId: `v${versions}`,
      ...extra,
    };
    objects.set(`${bucket}/${key}`, object);
    return object;
  };
  const find = (ref: ObjectRef): MemoryObject => {
    const object = objects.get(`${ref.bucket}/${ref.key}`);
    if (object === undefined)
      throw new PermanentError('file-changed', `${ref.key} no longer exists`);
    if (ref.etag !== undefined && ref.etag !== object.etag) {
      throw new PermanentError(
        'file-changed',
        `${ref.key} was replaced after the batch was validated (its ETag changed)`,
      );
    }
    return object;
  };
  return {
    put: (bucket, key, body) => put(bucket, key, body),
    readStart: (ref, length) => Promise.resolve(find(ref).body.slice(0, length)),
    readRange: (ref, offset, length) =>
      Promise.resolve(find(ref).body.slice(offset, offset + Math.max(length, 0))),
    stream: (ref) => {
      const { body } = find(ref);
      // Several chunks, as S3 streams them.
      const chunks = Array.from({ length: Math.ceil(body.byteLength / 7) || 1 }, (_, i) =>
        body.slice(i * 7, i * 7 + 7),
      );
      return Promise.resolve(Readable.from(chunks));
    },
    download: async (ref, path) => {
      await writeFile(path, find(ref).body);
    },
    copy: (from, to, options) => {
      const source = find(from);
      const copied = put(to.bucket, to.key, source.body, {
        contentType: options.contentType,
        metadata: options.metadata,
        ...(options.contentDisposition !== undefined
          ? { contentDisposition: options.contentDisposition }
          : {}),
      });
      return Promise.resolve({
        versionId: copied.versionId ?? null,
        sha256: createHash('sha256').update(source.body).digest('hex'),
      });
    },
    upload: async (path, to, options) => {
      put(to.bucket, to.key, new Uint8Array(await readFile(path)), {
        contentType: options.contentType,
        metadata: options.metadata,
      });
    },
    list: (bucket, prefix) =>
      Promise.resolve(
        [...objects.keys()]
          .filter((key) => key.startsWith(`${bucket}/${prefix}`))
          .map((key) => key.slice(bucket.length + 1))
          .sort(),
      ),
    putText: (to, body, contentType) => {
      put(to.bucket, to.key, new TextEncoder().encode(body), { contentType });
      return Promise.resolve();
    },
  };
}
