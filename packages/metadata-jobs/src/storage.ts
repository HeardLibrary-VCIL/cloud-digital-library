import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

/**
 * What the jobs read and write in S3: import sheets in the ingest bucket, export files in the
 * artifacts bucket. Lambda uses `s3JobStorage`; tests use `memoryJobStorage`.
 */

/** Streams one object: parts go up as they fill, so memory stays flat for any export size. */
export interface ObjectWriter {
  write(chunk: Uint8Array): Promise<void>;
  /** Finishes the object and returns its size in bytes. */
  complete(): Promise<{ readonly size: number }>;
  /** Discards what was written (an unfinished multipart upload). */
  abort(): Promise<void>;
}

export interface NewObject {
  readonly key: string;
  readonly contentType: string;
  /** The name a browser saves the download as (`Content-Disposition: attachment`). */
  readonly downloadName: string;
}

export interface JobStorage {
  /** The size of the sheet at `key`, or `undefined` when there is none. */
  sheetSize(key: string): Promise<number | undefined>;
  readSheet(key: string): Promise<Uint8Array>;
  createExport(object: NewObject): ObjectWriter;
}

/** S3 multipart parts must be at least 5 MiB (except the last); 8 MiB keeps requests few. */
export const PART_SIZE = 8 * 1024 * 1024;

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function attachment(name: string): string {
  // Names are ASCII by construction (exportFileName); quote them anyway.
  return `attachment; filename="${name.replace(/["\\]/g, '_')}"`;
}

export function s3JobStorage(
  client: S3Client,
  buckets: { readonly ingest: string; readonly artifacts: string },
): JobStorage {
  return {
    // A listing rather than HeadObject: the role's s3:ListBucket is conditioned on s3:prefix,
    // which HeadObject does not carry, so S3 would answer a missing key with 403, not 404.
    async sheetSize(key) {
      const page = await client.send(
        new ListObjectsV2Command({ Bucket: buckets.ingest, Prefix: key, MaxKeys: 1 }),
      );
      const object = page.Contents?.[0];
      return object?.Key === key ? (object.Size ?? 0) : undefined;
    },
    async readSheet(key) {
      const response = await client.send(
        new GetObjectCommand({ Bucket: buckets.ingest, Key: key }),
      );
      if (response.Body === undefined) throw new Error(`s3://${buckets.ingest}/${key} has no body`);
      return response.Body.transformToByteArray();
    },
    createExport({ key, contentType, downloadName }) {
      const target = {
        Bucket: buckets.artifacts,
        Key: key,
        ContentType: contentType,
        ContentDisposition: attachment(downloadName),
      };
      let buffered: Uint8Array[] = [];
      let bufferedSize = 0;
      let total = 0;
      let uploadId: string | undefined;
      const parts: { ETag: string; PartNumber: number }[] = [];

      const uploadPart = async (body: Uint8Array) => {
        if (uploadId === undefined) {
          const created = await client.send(new CreateMultipartUploadCommand(target));
          if (created.UploadId === undefined) throw new Error('S3 returned no UploadId');
          uploadId = created.UploadId;
        }
        const PartNumber = parts.length + 1;
        const { ETag } = await client.send(
          new UploadPartCommand({
            Bucket: buckets.artifacts,
            Key: key,
            UploadId: uploadId,
            PartNumber,
            Body: body,
          }),
        );
        if (ETag === undefined) throw new Error(`S3 returned no ETag for part ${PartNumber}`);
        parts.push({ ETag, PartNumber });
      };

      return {
        async write(chunk) {
          buffered.push(chunk);
          bufferedSize += chunk.byteLength;
          total += chunk.byteLength;
          if (bufferedSize >= PART_SIZE) {
            const body = concat(buffered, bufferedSize);
            buffered = [];
            bufferedSize = 0;
            await uploadPart(body);
          }
        },
        async complete() {
          const rest = concat(buffered, bufferedSize);
          if (uploadId === undefined) {
            // Small files (most exports) are one PUT.
            await client.send(new PutObjectCommand({ ...target, Body: rest }));
          } else {
            if (rest.byteLength > 0) await uploadPart(rest);
            await client.send(
              new CompleteMultipartUploadCommand({
                Bucket: buckets.artifacts,
                Key: key,
                UploadId: uploadId,
                MultipartUpload: { Parts: parts },
              }),
            );
          }
          return { size: total };
        },
        async abort() {
          if (uploadId === undefined) return;
          await client.send(
            new AbortMultipartUploadCommand({
              Bucket: buckets.artifacts,
              Key: key,
              UploadId: uploadId,
            }),
          );
        },
      };
    },
  };
}

/** A stored export in `memoryJobStorage`. */
export interface MemoryObject {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly downloadName: string;
}

/** In-memory buckets for tests: `sheets` (ingest keys) and `exports` (artifact keys). */
export function memoryJobStorage(
  sheets = new Map<string, Uint8Array>(),
  exports = new Map<string, MemoryObject>(),
): JobStorage & {
  readonly sheets: Map<string, Uint8Array>;
  readonly exports: Map<string, MemoryObject>;
} {
  return {
    sheets,
    exports,
    sheetSize: (key) => Promise.resolve(sheets.get(key)?.byteLength),
    readSheet(key) {
      const found = sheets.get(key);
      return found !== undefined ? Promise.resolve(found) : Promise.reject(new Error(key));
    },
    createExport({ key, contentType, downloadName }) {
      const chunks: Uint8Array[] = [];
      let size = 0;
      return {
        write(chunk) {
          chunks.push(chunk);
          size += chunk.byteLength;
          return Promise.resolve();
        },
        complete() {
          exports.set(key, { body: concat(chunks, size), contentType, downloadName });
          return Promise.resolve({ size });
        },
        abort() {
          chunks.length = 0;
          return Promise.resolve();
        },
      };
    },
  };
}
