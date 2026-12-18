import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { required, type AdminApiSession } from './admin-api.js';
import { awsClientConfig } from './stage.js';

/**
 * Run-scoped cleanup for the export and import tests (S9): the files of the run's exports
 * (artifacts bucket) and import sheets (ingest bucket), then the exports and imports themselves
 * (their rows cascade). Works are deleted by the callers' own cleanup. A run's jobs are those its
 * throwaway users created, plus the ids in `created` (existing staff on demo and share).
 */

const s3 = new S3Client(awsClientConfig);

async function deletePrefix(bucket: string, prefix: string): Promise<void> {
  const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  const keys = (page.Contents ?? []).flatMap((o) => (o.Key !== undefined ? [{ Key: o.Key }] : []));
  if (keys.length > 0) {
    await s3.send(
      new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
    );
  }
}

export async function cleanUpMetadataJobs(
  session: AdminApiSession,
  run: string,
  created: { readonly exports: readonly string[]; readonly imports: readonly string[] } = {
    exports: [],
    imports: [],
  },
): Promise<{ exports: number; imports: number }> {
  const like = `${run}%`;
  const ids = (list: readonly string[]) =>
    sql.join([sql`null::uuid`, ...list.map((id) => sql`${id}::uuid`)], sql`, `);
  const exports = rowsOf<{ id: string }>(
    await session.db.execute(
      sql`select id from exports where created_by like ${like} or id in (${ids(created.exports)})`,
    ),
  );
  const imports = rowsOf<{ id: string }>(
    await session.db.execute(
      sql`select id from metadata_imports where created_by like ${like} or id in (${ids(created.imports)})`,
    ),
  );
  for (const { id } of exports) {
    await deletePrefix(required(session.data, 'ArtifactsBucketName'), `exports/${id}/`);
  }
  for (const { id } of imports) {
    await deletePrefix(required(session.data, 'IngestBucketName'), `imports/${id}/`);
  }
  await session.db.execute(
    sql`delete from exports where created_by like ${like} or id in (${ids(created.exports)})`,
  );
  await session.db.execute(
    sql`delete from metadata_imports where created_by like ${like} or id in (${ids(created.imports)})`,
  );
  return { exports: exports.length, imports: imports.length };
}

/** Polls `path` (an export or import) as `who` until its status is no longer one of `busy`. */
export async function waitForJob<T extends { status: string }>(
  session: AdminApiSession,
  path: string,
  busy: readonly string[],
  timeoutMs = 300_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await session.call('viewer', 'GET', path);
    if (response.status !== 200)
      throw new Error(`GET ${path}: ${String(response.status)} ${response.text}`);
    const job = response.json() as T;
    if (!busy.includes(job.status)) return job;
    if (Date.now() > deadline) throw new Error(`${path} is still ${job.status}`);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
}
