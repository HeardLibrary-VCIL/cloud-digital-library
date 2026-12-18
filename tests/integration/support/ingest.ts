import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import {
  framesPrefix,
  mediaPrefix,
  textPrefix,
} from '../../../packages/iiif-image/src/pairtree.js';
import { required, type AdminApiSession } from './admin-api.js';
import { awsClientConfig } from './stage.js';

/**
 * Run-scoped cleanup for the batch tests (S5a, S5b, S16b, S16d): a batch's uploads, manifests
 * and reports, the masters, pyramids, streams, caption tracks, frame captures, PDF pages and
 * download copies of the works the run created, then the works and batches themselves.
 */

const s3 = new S3Client(awsClientConfig);

async function deletePrefix(bucket: string, prefix: string): Promise<void> {
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    const keys = (page.Contents ?? []).flatMap((o) =>
      o.Key !== undefined ? [{ Key: o.Key }] : [],
    );
    if (keys.length > 0) {
      await s3.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
      );
    }
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
}

/** Deletes every version of the given keys (the masters bucket is versioned). */
async function deleteAllVersions(bucket: string, keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    const versions = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key }));
    const objects = [...(versions.Versions ?? []), ...(versions.DeleteMarkers ?? [])].flatMap(
      (v) =>
        v.Key === key && v.VersionId !== undefined ? [{ Key: key, VersionId: v.VersionId }] : [],
    );
    if (objects.length > 0) {
      await s3.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }),
      );
    }
  }
}

export async function cleanUpIngest(
  session: AdminApiSession,
  run: string,
  batchIds: readonly string[],
): Promise<void> {
  const data = session.data;
  for (const id of batchIds) {
    await deletePrefix(required(data, 'IngestBucketName'), `batches/${id}/`);
    await deletePrefix(required(data, 'ArtifactsBucketName'), `batches/${id}/`);
  }
  const fileSets = rowsOf<{ id: string; master: string | null; pyramid: string | null }>(
    await session.db.execute(sql`
      select f.id, f.master_key as master, f.pyramid_key as pyramid
      from file_sets f join works w on w.id = f.work_id
      where w.accession_number like ${`${run}%`}`),
  );
  // Streams, caption tracks and frame captures of video and audio (S16b).
  for (const { id } of fileSets) {
    await deletePrefix(required(data, 'MediaBucketName'), mediaPrefix(id));
    await deletePrefix(required(data, 'DerivativesBucketName'), framesPrefix(id));
    // Raw Textract responses of PDF pages (S16e).
    await deletePrefix(required(data, 'DerivativesBucketName'), textPrefix(id));
  }
  await deleteAllVersions(
    required(data, 'MastersBucketName'),
    fileSets.flatMap((f) => (f.master !== null ? [f.master] : [])),
  );
  const pyramids = fileSets.flatMap((f) => (f.pyramid !== null ? [{ Key: f.pyramid }] : []));
  if (pyramids.length > 0) {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: required(data, 'DerivativesBucketName'),
        Delete: { Objects: pyramids, Quiet: true },
      }),
    );
  }
  // The pages of PDFs and multi-page TIFFs, each under its own id in the derivatives bucket
  // (S16d, S16h); the PDFs' download
  // copies went with the media prefix above.
  const pages = rowsOf<{ key: string }>(
    await session.db.execute(sql`
      select d.key
      from file_set_derivatives d join file_sets f on f.id = d.file_set_id
      join works w on w.id = f.work_id
      where w.accession_number like ${`${run}%`} and d.kind = 'page'`),
  ).map((d) => ({ Key: d.key }));
  for (let at = 0; at < pages.length; at += 1000) {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: required(data, 'DerivativesBucketName'),
        Delete: { Objects: pages.slice(at, at + 1000), Quiet: true },
      }),
    );
  }
  await session.db.execute(sql`delete from works where accession_number like ${`${run}%`}`);
  if (batchIds.length > 0) {
    const ids = sql.join(
      batchIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await session.db.execute(sql`delete from ingest_batches where id in (${ids})`);
  }
}

const FINAL = ['completed', 'completed_with_errors', 'failed'];

/** Polls the batch until processing ended. */
export async function waitForProcessing<T extends { status: string }>(
  session: AdminApiSession,
  batchId: string,
  timeoutMs = 600_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const batch = (await session.call('viewer', 'GET', `/batches/${batchId}`)).json() as T;
    if (FINAL.includes(batch.status)) return batch;
    if (Date.now() > deadline) throw new Error(`batch ${batchId} is still ${batch.status}`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

interface UploadUrl {
  url: string;
  headers: Record<string, string>;
}

/**
 * Creates a batch labelled `run`, uploads `sheet` and `files` (path → [content type, bytes])
 * through presigned URLs, validates it and returns it once validation ended (`valid` or
 * `invalid`). Its id is pushed to `batchIds` for `cleanUpIngest`.
 */
export async function uploadAndValidate<T extends { id: string; status: string }>(
  session: AdminApiSession,
  run: string,
  batchIds: string[],
  sheet: string,
  files: Record<string, [string, Uint8Array]>,
): Promise<T> {
  const created = await session.call('editor', 'POST', '/batches', { body: { label: run } });
  if (created.status !== 201) throw new Error(`POST /batches: ${created.status} ${created.text}`);
  const batch = created.json() as T;
  batchIds.push(batch.id);
  const sheetBytes = new TextEncoder().encode(sheet);
  const entries = Object.entries(files);
  const signed = await session.call('editor', 'POST', `/batches/${batch.id}/uploads`, {
    body: {
      sheet: { size: sheetBytes.byteLength },
      files: entries.map(([path, [contentType, body]]) => ({
        path,
        contentType,
        size: body.byteLength,
      })),
    },
  });
  if (signed.status !== 200) throw new Error(`uploads: ${signed.status} ${signed.text}`);
  const uploads = signed.json() as { sheet: UploadUrl; files: UploadUrl[] };
  const puts: [UploadUrl, Uint8Array][] = [
    [uploads.sheet, sheetBytes],
    ...uploads.files.map(
      (u, i) => [u, entries[i]?.[1][1] ?? new Uint8Array()] as [UploadUrl, Uint8Array],
    ),
  ];
  for (const [target, body] of puts) {
    const put = await fetch(target.url, { method: 'PUT', headers: target.headers, body });
    if (put.status !== 200) throw new Error(`PUT upload: ${put.status} ${await put.text()}`);
  }
  const started = await session.call('editor', 'POST', `/batches/${batch.id}/validate`);
  if (started.status !== 202) throw new Error(`validate: ${started.status} ${started.text}`);
  for (const deadline = Date.now() + 150_000; ;) {
    const current = (await session.call('viewer', 'GET', `/batches/${batch.id}`)).json() as T;
    if (current.status !== 'validating') return current;
    if (Date.now() > deadline) throw new Error('still validating');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/** `uploadAndValidate`, for a batch that must be `valid`. */
export async function uploadValidBatch<T extends { id: string; status: string }>(
  session: AdminApiSession,
  run: string,
  batchIds: string[],
  sheet: string,
  files: Record<string, [string, Uint8Array]>,
): Promise<T> {
  const batch = await uploadAndValidate<T>(session, run, batchIds, sheet, files);
  if (batch.status !== 'valid') {
    const rows = await session.call('viewer', 'GET', `/batches/${batch.id}/rows`);
    throw new Error(`batch is ${batch.status}: ${rows.text}`);
  }
  return batch;
}
