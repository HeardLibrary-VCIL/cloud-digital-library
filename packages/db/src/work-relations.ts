import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database, Executor } from './client.js';
import { InvalidReferenceError, NotFoundError } from './errors.js';
import { listPages, type PageSummary } from './media.js';
import { collections, collectionWorks, fileSets, works, type FileSetRole } from './schema.js';
import { missOnVersion, recordWrite, type Actor, type Work } from './works.js';

/**
 * What the staff UI shows around a work (slice S8): its file sets in display order, the order
 * change (a work write: version guard, revision, document rebuild and outbox event in one
 * transaction, ADR 0020), and the collections it belongs to.
 */

export type FileSet = typeof fileSets.$inferSelect;

export interface WorkCollection {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly position: number;
}

async function requireWork(db: Executor, workId: string): Promise<void> {
  const found = await db.select({ id: works.id }).from(works).where(eq(works.id, workId));
  if (found.length === 0) throw new NotFoundError('work', workId);
}

/** The work's file sets: access files (`A`) before preservation files (`P`), each by rank. */
export async function listWorkFileSets(db: Executor, workId: string): Promise<FileSet[]> {
  await requireWork(db, workId);
  return db
    .select()
    .from(fileSets)
    .where(eq(fileSets.workId, workId))
    .orderBy(asc(fileSets.role), asc(fileSets.rank), asc(fileSets.id));
}

/**
 * Puts the work's file sets of one role in the given order (ranks 1..n). `fileSetIds` must
 * name each of those file sets exactly once (otherwise 422, nothing changes). Bumps the work's
 * version like any other edit, so a stale `expectedVersion` fails with 412.
 */
export async function reorderFileSets(
  db: Database,
  workId: string,
  expectedVersion: number,
  role: FileSetRole,
  fileSetIds: readonly string[],
  actor: Actor,
): Promise<{ readonly work: Work; readonly fileSets: FileSet[] }> {
  return db.transaction(async (tx) => {
    const [work] = await tx
      .update(works)
      .set({
        version: sql`${works.version} + 1`,
        updatedAt: sql`now()`,
        updatedBy: actor.username,
      })
      .where(and(eq(works.id, workId), eq(works.version, expectedVersion)))
      .returning();
    if (!work) return missOnVersion(tx, workId, expectedVersion);

    const current = await tx
      .select({ id: fileSets.id })
      .from(fileSets)
      .where(and(eq(fileSets.workId, workId), eq(fileSets.role, role)));
    const known = new Set(current.map((row) => row.id));
    if (
      new Set(fileSetIds).size !== fileSetIds.length ||
      fileSetIds.length !== known.size ||
      !fileSetIds.every((id) => known.has(id))
    ) {
      throw new InvalidReferenceError(
        'file_sets_order',
        `fileSetIds must list each of the work's ${String(known.size)} ${role} file sets exactly once`,
      );
    }
    if (fileSetIds.length > 0) {
      const order = sql.join(
        fileSetIds.map((id, index) => sql`(${id}::uuid, ${index + 1}::integer)`),
        sql`, `,
      );
      await tx.execute(sql`
        update ${fileSets} as f
        set rank = o.rank, updated_at = now()
        from (values ${order}) as o(id, rank)
        where f.id = o.id and f.work_id = ${workId}::uuid`);
    }
    await recordWrite(tx, work, 'updated', actor, ['fileSetOrder']);
    const reordered = await tx
      .select()
      .from(fileSets)
      .where(eq(fileSets.workId, workId))
      .orderBy(asc(fileSets.role), asc(fileSets.rank), asc(fileSets.id));
    return { work, fileSets: reordered };
  });
}

/** The collections the work belongs to, by title. */
export async function listWorkCollections(db: Executor, workId: string): Promise<WorkCollection[]> {
  await requireWork(db, workId);
  return db
    .select({
      id: collections.id,
      slug: collections.slug,
      title: collections.title,
      position: collectionWorks.position,
    })
    .from(collectionWorks)
    .innerJoin(collections, eq(collections.id, collectionWorks.collectionId))
    .where(eq(collectionWorks.workId, workId))
    .orderBy(asc(collections.title), asc(collections.id));
}

/**
 * The pages of one PDF file set of a work (S16d), from page `after`, with `hasMore`; a file set
 * that is not the work's is missing (`NotFoundError`), one without pages has none.
 */
export async function listWorkFileSetPages(
  db: Executor,
  workId: string,
  fileSetId: string,
  options: { readonly after?: number; readonly limit: number },
): Promise<{ readonly items: PageSummary[]; readonly hasMore: boolean }> {
  const found = await db
    .select({ id: fileSets.id })
    .from(fileSets)
    .where(and(eq(fileSets.id, fileSetId), eq(fileSets.workId, workId)));
  if (found.length === 0) throw new NotFoundError('file set', fileSetId);
  const rows = await listPages(db, fileSetId, {
    ...(options.after !== undefined ? { after: options.after } : {}),
    limit: options.limit + 1,
  });
  return { items: rows.slice(0, options.limit), hasMore: rows.length > options.limit };
}
