import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { s3ObjectStore } from '../src/process/objects.js';

const s3 = mockClient(S3Client);
const store = s3ObjectStore(new S3Client({ region: 'us-east-1' }));
afterEach(() => {
  s3.reset();
});

const upload = { bucket: 'ingest', key: 'batches/b/files/box 1/a+b.tif', etag: '"abc"' };
const s3Error = (name: string, httpStatusCode: number) =>
  new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });
const body = (bytes: number[]) =>
  ({ transformToByteArray: () => Promise.resolve(new Uint8Array(bytes)) }) as never;
const SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const SHA_BASE64 = Buffer.from(SHA, 'hex').toString('base64');

describe('s3ObjectStore', () => {
  it('reads ranges at the validated ETag', async () => {
    s3.on(GetObjectCommand).resolves({ Body: body([1, 2, 3]) });
    expect(await store.readRange(upload, 10, 3)).toEqual(new Uint8Array([1, 2, 3]));
    expect(s3.commandCalls(GetObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'ingest',
      Key: upload.key,
      IfMatch: '"abc"',
      Range: 'bytes=10-12',
    });
    s3.on(GetObjectCommand).rejects(s3Error('InvalidRange', 416));
    expect(await store.readRange(upload, 100, 3)).toEqual(new Uint8Array());
  });

  it('turns a replaced or deleted upload into file-changed', async () => {
    s3.on(GetObjectCommand).rejects(s3Error('PreconditionFailed', 412));
    await expect(store.readStart(upload, 10)).rejects.toMatchObject({
      name: 'PermanentError',
      code: 'file-changed',
    });
    s3.on(GetObjectCommand).rejects(s3Error('NoSuchKey', 404));
    await expect(store.readStart(upload, 10)).rejects.toMatchObject({ code: 'file-changed' });
    s3.on(GetObjectCommand).rejects(s3Error('SlowDown', 503));
    await expect(store.readStart(upload, 10)).rejects.toMatchObject({ name: 'SlowDown' });
  });

  it('copies with an encoded source, If-Match and a full-object SHA-256', async () => {
    s3.on(CopyObjectCommand).resolves({
      VersionId: 'v1',
      CopyObjectResult: { ChecksumSHA256: SHA_BASE64 },
    });
    const result = await store.copy(
      upload,
      { bucket: 'masters', key: 'masters/aa/x.tif' },
      { contentType: 'image/tiff', metadata: { 'cdl-sha256': SHA } },
    );
    expect(result).toEqual({ versionId: 'v1', sha256: SHA });
    expect(s3.commandCalls(CopyObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'masters',
      Key: 'masters/aa/x.tif',
      CopySource: 'ingest/batches/b/files/box%201/a%2Bb.tif',
      CopySourceIfMatch: '"abc"',
      ChecksumAlgorithm: 'SHA256',
      MetadataDirective: 'REPLACE',
      TaggingDirective: 'REPLACE',
      ContentType: 'image/tiff',
      Metadata: { 'cdl-sha256': SHA },
    });
  });

  it('reads the checksum back when the copy response has none', async () => {
    s3.on(CopyObjectCommand).resolves({ VersionId: 'v2', CopyObjectResult: {} });
    s3.on(HeadObjectCommand).resolves({ ChecksumSHA256: SHA_BASE64, ChecksumType: 'FULL_OBJECT' });
    expect(
      await store.copy(upload, { bucket: 'm', key: 'k' }, { contentType: 'x', metadata: {} }),
    ).toEqual({ versionId: 'v2', sha256: SHA });
    expect(s3.commandCalls(HeadObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'm',
      Key: 'k',
      VersionId: 'v2',
      ChecksumMode: 'ENABLED',
    });
    s3.on(HeadObjectCommand).resolves({ ChecksumSHA256: SHA_BASE64, ChecksumType: 'COMPOSITE' });
    expect(
      (await store.copy(upload, { bucket: 'm', key: 'k' }, { contentType: 'x', metadata: {} }))
        .sha256,
    ).toBeNull();
  });

  it('uploads a local file with its length, type and metadata', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cdl-objects-')), 'p.tif');
    writeFileSync(path, 'pyramid');
    s3.on(PutObjectCommand).resolves({});
    await store.upload(
      path,
      { bucket: 'd', key: 'pyramids/x.tif' },
      {
        contentType: 'image/tiff',
        metadata: { 'iiif-width': '1' },
      },
    );
    expect(s3.commandCalls(PutObjectCommand)[0]?.args[0].input).toMatchObject({
      Bucket: 'd',
      Key: 'pyramids/x.tif',
      ContentLength: 7,
      ContentType: 'image/tiff',
      Metadata: { 'iiif-width': '1' },
    });
  });
});
