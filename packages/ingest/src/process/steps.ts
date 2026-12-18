import { masterKey } from '@cdl/iiif-image/pairtree';
import { createHash } from 'node:crypto';
import { sniffMime, SNIFF_BYTES } from '../mime.js';
import { PermanentError } from './errors.js';
import type { DigestResult, MasterResult, MimeResult } from './events.js';
import type { ObjectRef, ObjectStore } from './objects.js';
import type { ProcessingItem } from '@cdl/db';

/**
 * The mime, digest and master steps of ProcessFileSet (build plan §4, §6.4; ADR 0025). Each reads
 * the upload at the ETag validation recorded, so all of them see the same bytes.
 */

/** The upload of `item` in the ingest bucket, pinned to the validated version. */
export function uploadOf(item: ProcessingItem, ingestBucket: string): ObjectRef {
  return { bucket: ingestBucket, key: item.key, etag: item.etag };
}

/** The media type from the file's first bytes (the rule validation used, ADR 0023). */
export async function sniffStep(store: ObjectStore, upload: ObjectRef): Promise<MimeResult> {
  const head = await store.readStart(upload, SNIFF_BYTES);
  return { mime: (await sniffMime(head, upload.key)).mime };
}

/**
 * Full-object SHA-256 and MD5 in one streaming pass (build plan §4: S3's multipart checksums
 * are composites, BagIt and APTrust expect full-object digests), checked against the size
 * validation recorded.
 */
export async function digestStep(
  store: ObjectStore,
  upload: ObjectRef,
  expectedSize: number,
): Promise<DigestResult> {
  const sha256 = createHash('sha256');
  const md5 = createHash('md5');
  let size = 0;
  for await (const chunk of await store.stream(upload)) {
    sha256.update(chunk);
    md5.update(chunk);
    size += chunk.byteLength;
  }
  if (size !== expectedSize) {
    throw new PermanentError(
      'size-mismatch',
      `${upload.key} has ${size} bytes, but ${expectedSize} were validated`,
    );
  }
  return { sha256: sha256.digest('hex'), md5: md5.digest('hex'), size };
}

/**
 * Server-side copy of the upload into the masters bucket under the file set's pairtree key, with
 * its digests and origin as object metadata. S3 computes the copy's full-object SHA-256, which
 * must equal the digest step's: the master is verified without reading it back.
 */
export async function masterStep(
  store: ObjectStore,
  upload: ObjectRef,
  item: ProcessingItem,
  facts: { readonly mime: string; readonly digest: DigestResult; readonly mastersBucket: string },
): Promise<MasterResult> {
  const key = masterKey(item.fileSetId, item.key);
  const copied = await store.copy(
    upload,
    { bucket: facts.mastersBucket, key },
    {
      contentType: facts.mime,
      metadata: {
        'cdl-sha256': facts.digest.sha256,
        'cdl-md5': facts.digest.md5,
        'cdl-batch': item.batchId,
        'cdl-file-set': item.fileSetId,
        // S3 metadata is ASCII; upload paths are (ADR 0023), but encode to be safe.
        'cdl-source': encodeURI(item.key.replace(/^batches\/[^/]+\/files\//, '')),
      },
    },
  );
  if (copied.sha256 === null) {
    throw new Error(`S3 returned no full-object SHA-256 for the copy of ${upload.key}`);
  }
  if (copied.sha256 !== facts.digest.sha256) {
    throw new PermanentError(
      'checksum-mismatch',
      `The master copy of ${upload.key} has SHA-256 ${copied.sha256}, the upload ${facts.digest.sha256}`,
    );
  }
  return { key, versionId: copied.versionId };
}
