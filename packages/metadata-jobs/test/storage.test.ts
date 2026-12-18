import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { PART_SIZE, s3JobStorage } from '../src/storage.js';

const s3 = mockClient(S3Client);
const storage = s3JobStorage(new S3Client({}), { ingest: 'ingest-b', artifacts: 'artifacts-b' });
const object = { key: 'exports/x/f.csv', contentType: 'text/csv', downloadName: 'f.csv' };

beforeEach(() => {
  s3.reset();
});

describe('S3 job storage', () => {
  it('writes a small export as one PUT, saved as an attachment', async () => {
    s3.on(PutObjectCommand).resolves({});
    const writer = storage.createExport(object);
    await writer.write(new Uint8Array([1, 2]));
    await writer.write(new Uint8Array([3]));
    expect(await writer.complete()).toEqual({ size: 3 });
    const put = s3.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(put).toMatchObject({
      Bucket: 'artifacts-b',
      Key: 'exports/x/f.csv',
      ContentType: 'text/csv',
      ContentDisposition: 'attachment; filename="f.csv"',
    });
    expect(put?.Body).toEqual(new Uint8Array([1, 2, 3]));
    expect(s3.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  it('streams a large export in parts and aborts an unfinished one', async () => {
    s3.on(CreateMultipartUploadCommand).resolves({ UploadId: 'u1' });
    s3.on(UploadPartCommand).callsFake((input: { PartNumber: number }) => ({
      ETag: `"e${String(input.PartNumber)}"`,
    }));
    s3.on(CompleteMultipartUploadCommand).resolves({});
    const writer = storage.createExport(object);
    await writer.write(new Uint8Array(PART_SIZE));
    await writer.write(new Uint8Array(10));
    expect(await writer.complete()).toEqual({ size: PART_SIZE + 10 });
    expect(s3.commandCalls(UploadPartCommand).map((c) => c.args[0].input.PartNumber)).toEqual([
      1, 2,
    ]);
    expect(s3.commandCalls(CompleteMultipartUploadCommand)[0]?.args[0].input).toMatchObject({
      UploadId: 'u1',
      MultipartUpload: {
        Parts: [
          { ETag: '"e1"', PartNumber: 1 },
          { ETag: '"e2"', PartNumber: 2 },
        ],
      },
    });

    s3.on(AbortMultipartUploadCommand).resolves({});
    const unfinished = storage.createExport(object);
    await unfinished.write(new Uint8Array(PART_SIZE));
    await unfinished.abort();
    expect(s3.commandCalls(AbortMultipartUploadCommand)[0]?.args[0].input).toMatchObject({
      Bucket: 'artifacts-b',
      UploadId: 'u1',
    });
  });

  it('stats import sheets by listing their exact key', async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'imports/a/sheet.csv', Size: 42 }] });
    expect(await storage.sheetSize('imports/a/sheet.csv')).toBe(42);
    expect(s3.commandCalls(ListObjectsV2Command)[0]?.args[0].input).toEqual({
      Bucket: 'ingest-b',
      Prefix: 'imports/a/sheet.csv',
      MaxKeys: 1,
    });
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'imports/a/sheet.csv.bak' }] });
    expect(await storage.sheetSize('imports/a/sheet.csv')).toBeUndefined();
  });
});
