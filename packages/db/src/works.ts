import { MODS_PROFILE_VERSION, recordYearRange, type ModsRecord } from '@cdl/domain';
import { and, asc, desc, eq, exists, gt, lt, or, sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Database, type Executor } from './client.js';
import {
  ConflictError,
  NotFoundError,
  PreconditionFailedError,
  postgresErrorOf,
  UNIQUE_VIOLATION,
} from './errors.js';
import { appendOutbox, changedFields, type WorkChange } from './outbox.js';
import {
  collections,
  collectionWorks,
  VISIBILITIES,
  workDocuments,
  works,
  workRevisions,
  type Visibility,
  type WorkBehavior,
  type WorkType,
} from './schema.js';
import {
  decadeFacet,
  DEFAULT_FACET_LIMIT,
  facetTerms,
  jsonValue,
  MAX_FACET_LIMIT,
  yearOverlap,
  type FacetValue,
  type YearRange,
} from './search.js';
import { searchQuery } from './search-query.js';

/**
 * The work repository: every write is one transaction that (1) changes the row, guarded by the
 * caller's version for updates and deletes, (2) snapshots it into `work_revisions`, (3) rebuilds
 * its `work_documents` row and (4) appends a `work.changed` outbox event (build plan §6.5,
 * ADR 0020). Records are validated against the MODS profile by the caller.
 */

export type Work = typeof works.$inferSelect;
export type WorkRevision = typeof workRevisions.$inferSelect;

/** Who made a change: the Cognito username, stored in the audit columns. */
export interface Actor {
  readonly username: string;
}

export interface NewWork {
  readonly accessionNumber: string;
  readonly mods: ModsRecord;
  readonly workType?: WorkType;
  readonly behavior?: WorkBehavior | null;
  readonly visibility?: Visibility;
}

/** Fields to change; absent fields keep their value, `behavior: null` clears it. */
export interface WorkChanges {
  readonly accessionNumber?: string;
  readonly mods?: ModsRecord;
  readonly workType?: WorkType;
  readonly behavior?: WorkBehavior | null;
  readonly visibility?: Visibility;
  /** Published works with `visibility: 'public'` appear in the Public API (ADR 0021). */
  readonly published?: boolean;
}

export interface WorkSummary {
  readonly id: string;
  readonly accessionNumber: string;
  readonly title: string | null;
  readonly workType: WorkType;
  readonly visibility: Visibility;
  readonly published: boolean;
  readonly version: number;
  readonly updatedAt: Date;
}

export interface Page<T> {
  readonly items: T[];
  /** True when more rows follow the last item. */
  readonly hasMore: boolean;
}

export const MAX_PAGE_SIZE = 100;

/** Columns derived from the record on every write. */
export function derivedFromMods(mods: ModsRecord) {
  const years = recordYearRange(mods);
  return {
    mods,
    profileVersion: MODS_PROFILE_VERSION,
    yearStart: years?.start ?? null,
    yearEnd: years?.end ?? null,
  };
}

function accessionConflict(accessionNumber: string): ConflictError {
  return new ConflictError(
    'works_accession_number_unique',
    `A work with accession number ${accessionNumber} already exists`,
  );
}

/** A `work_revisions` snapshot: the work row as the API shows it (camelCase, ISO timestamps). */
export function revisionSnapshot(work: Work): Record<string, unknown> {
  return JSON.parse(JSON.stringify(work)) as Record<string, unknown>;
}

/**
 * Steps 2-4 of the write rule, for a row just inserted or updated. `fields` names what an update
 * changed, for consumers that react to some fields only (S11a, ADR 0039).
 */
export async function recordWrite(
  tx: Executor,
  work: Work,
  change: WorkChange,
  actor: Actor,
  fields?: readonly string[],
) {
  await tx.insert(workRevisions).values({
    workId: work.id,
    version: work.version,
    snapshot: revisionSnapshot(work),
    createdBy: actor.username,
  });
  await rebuildWorkDocument(tx, work.id);
  await appendOutbox(tx, {
    eventType: 'work.changed',
    id: work.id,
    version: work.version,
    change,
    actor: actor.username,
    ...(fields !== undefined ? { fields } : {}),
  });
}

/** Rebuilds the work's public read model (`work_documents`) from its current rows. */
export async function rebuildWorkDocument(tx: Executor, workId: string): Promise<void> {
  await tx.execute(sql`select rebuild_work_document(${workId}::uuid)`);
}

/** `rebuildWorkDocument` for several works in one statement (the ids travel as JSON). */
export async function rebuildWorkDocuments(
  tx: Executor,
  workIds: readonly string[],
): Promise<void> {
  if (workIds.length === 0) return;
  await tx.execute(
    sql`select rebuild_work_document(id::uuid) from jsonb_array_elements_text(${JSON.stringify(workIds)}::jsonb) as id`,
  );
}

/** 404 if the work is gone, otherwise 412: the version did not match. */
export async function missOnVersion(tx: Executor, id: string, expected: number): Promise<never> {
  const [current] = await tx
    .select({ version: works.version })
    .from(works)
    .where(eq(works.id, id))
    .limit(1);
  if (!current) throw new NotFoundError('work', id);
  throw new PreconditionFailedError('work', id, expected, current.version);
}

export async function createWork(db: Database, input: NewWork, actor: Actor): Promise<Work> {
  return db.transaction(async (tx) => {
    const [work] = await tx
      .insert(works)
      .values({
        accessionNumber: input.accessionNumber,
        ...(input.workType !== undefined ? { workType: input.workType } : {}),
        behavior: input.behavior ?? null,
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        ...derivedFromMods(input.mods),
        createdBy: actor.username,
        updatedBy: actor.username,
      })
      .onConflictDoNothing({ target: works.accessionNumber })
      .returning();
    if (!work) throw accessionConflict(input.accessionNumber);
    await recordWrite(tx, work, 'created', actor);
    return work;
  });
}

export async function updateWork(
  db: Database,
  id: string,
  expectedVersion: number,
  changes: WorkChanges,
  actor: Actor,
): Promise<Work> {
  try {
    return await db.transaction(async (tx) => {
      const [work] = await tx
        .update(works)
        .set({
          ...(changes.accessionNumber !== undefined
            ? { accessionNumber: changes.accessionNumber }
            : {}),
          ...(changes.workType !== undefined ? { workType: changes.workType } : {}),
          ...(changes.behavior !== undefined ? { behavior: changes.behavior } : {}),
          ...(changes.visibility !== undefined ? { visibility: changes.visibility } : {}),
          ...(changes.published !== undefined ? { published: changes.published } : {}),
          ...(changes.mods !== undefined ? derivedFromMods(changes.mods) : {}),
          version: sql`${works.version} + 1`,
          updatedAt: sql`now()`,
          updatedBy: actor.username,
        })
        .where(and(eq(works.id, id), eq(works.version, expectedVersion)))
        .returning();
      if (!work) return missOnVersion(tx, id, expectedVersion);
      await recordWrite(tx, work, 'updated', actor, changedFields(changes));
      return work;
    });
  } catch (error) {
    if (postgresErrorOf(error)?.code === UNIQUE_VIOLATION && changes.accessionNumber) {
      throw accessionConflict(changes.accessionNumber);
    }
    throw error;
  }
}

/** Deletes the work; its file sets, revisions, document and memberships cascade. */
export async function deleteWork(
  db: Database,
  id: string,
  expectedVersion: number,
  actor: Actor,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [deleted] = await tx
      .delete(works)
      .where(and(eq(works.id, id), eq(works.version, expectedVersion)))
      .returning({ id: works.id, version: works.version });
    if (!deleted) return missOnVersion(tx, id, expectedVersion);
    await appendOutbox(tx, {
      eventType: 'work.changed',
      id,
      version: deleted.version,
      change: 'deleted',
      actor: actor.username,
    });
  });
}

export async function getWork(db: Executor, id: string): Promise<Work | undefined> {
  const [work] = await db.select().from(works).where(eq(works.id, id)).limit(1);
  return work;
}

/** Filters of the staff works list; absent filters match every work. */
export interface WorkFilters {
  /**
   * Keywords, matched against the search document as the public search matches them
   * (`searchQuery`: accents do not matter, the last word may be a prefix) or as a
   * case-insensitive prefix of the accession number.
   */
  readonly q?: string | undefined;
  /** Only members of this collection. */
  readonly collectionId?: string | undefined;
  /** Only members of every one of these collections (facet drill-down). */
  readonly collectionIds?: readonly string[] | undefined;
  /** Only works with every one of these genres (as the search document lists them). */
  readonly genres?: readonly string[] | undefined;
  readonly visibility?: Visibility | undefined;
  readonly published?: boolean | undefined;
  /** Only works whose dates overlap this range. */
  readonly year?: YearRange | undefined;
  /** Only these works. */
  readonly workIds?: readonly string[] | undefined;
}

/** `works.id` is a member of `collectionId`. */
function memberOf(db: Executor, collectionId: string): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(collectionWorks)
      .where(
        and(eq(collectionWorks.workId, works.id), eq(collectionWorks.collectionId, collectionId)),
      ),
  );
}

/** `LIKE` pattern matching `text` literally at the start of a value. */
function prefixPattern(text: string): string {
  return `${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The SQL condition of `filters` on `works` (staff list, exports); undefined matches all. */
export function workFilterCondition(db: Executor, filters: WorkFilters): SQL | undefined {
  const q = filters.q?.trim();
  return and(
    q !== undefined && q !== ''
      ? or(
          sql`${works.accessionNumber} ilike ${prefixPattern(q)}`,
          exists(
            db
              .select({ one: sql`1` })
              .from(workDocuments)
              .where(
                and(
                  eq(workDocuments.workId, works.id),
                  sql`${workDocuments.search} @@ ${searchQuery(q)}`,
                ),
              ),
          ),
        )
      : undefined,
    filters.collectionId !== undefined ? memberOf(db, filters.collectionId) : undefined,
    ...(filters.collectionIds ?? []).map((id) => memberOf(db, id)),
    filters.genres !== undefined && filters.genres.length > 0
      ? exists(
          db
            .select({ one: sql`1` })
            .from(workDocuments)
            .where(
              and(
                eq(workDocuments.workId, works.id),
                // Scalar parameters (the Data API binds no arrays); `@>` uses the GIN index.
                // Genres are grouped by key (any spelling selects one, ADR 0054).
                sql`${workDocuments.facetGenres} @> array[${sql.join(
                  filters.genres.map((genre) => sql`facet_key(${genre})`),
                  sql`, `,
                )}]::text[]`,
              ),
            ),
        )
      : undefined,
    filters.visibility !== undefined ? eq(works.visibility, filters.visibility) : undefined,
    filters.published !== undefined ? eq(works.published, filters.published) : undefined,
    filters.year !== undefined
      ? yearOverlap(sql`${works.yearStart}`, sql`${works.yearEnd}`, filters.year)
      : undefined,
    // The Data API binds no arrays: the ids travel as JSON.
    filters.workIds !== undefined
      ? sql`${works.id} in (select jsonb_array_elements_text(${JSON.stringify(filters.workIds)}::jsonb)::uuid)`
      : undefined,
  );
}

/**
 * Works in id order (UUIDv7: creation order to the millisecond), keyset-paginated after `after`,
 * optionally filtered (staff search, collection members).
 */
export async function listWorks(
  db: Executor,
  options: {
    readonly after?: string | undefined;
    readonly limit: number;
  } & WorkFilters,
): Promise<Page<WorkSummary>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  const rows = await db
    .select({
      id: works.id,
      accessionNumber: works.accessionNumber,
      title: sql<string | null>`mods_display_title(${works.mods})`,
      workType: works.workType,
      visibility: works.visibility,
      published: works.published,
      version: works.version,
      updatedAt: works.updatedAt,
    })
    .from(works)
    .where(
      and(
        options.after !== undefined ? gt(works.id, options.after) : undefined,
        workFilterCondition(db, options),
      ),
    )
    .orderBy(asc(works.id))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}

/** Facet counts of the staff works list, over every work the filters match. */
export interface WorkFacets {
  /** Number of matching works. */
  readonly total: number;
  readonly facets: {
    /** Every visibility, in `VISIBILITIES` order, zero counts included. */
    readonly visibility: FacetValue[];
    /** `true` (published) then `false`, zero counts included. */
    readonly published: FacetValue[];
    /** Collections of any visibility (value: id, label: title), most frequent first. */
    readonly collection: FacetValue[];
    /** Genres, most frequent first. */
    readonly genre: FacetValue[];
    /** Decades (value `1890-1899`) in order, as the Public API counts them. */
    readonly year: FacetValue[];
  };
}

const VISIBILITY_LABELS: Readonly<Record<Visibility, string>> = {
  public: 'Public',
  institution: 'Institution',
  private: 'Private',
};

/** One `FacetValue` per fixed value, counted with `condition` over `matches as m`. */
function fixedFacet(values: readonly { value: string; label: string; condition: SQL }[]): SQL {
  return sql`json_build_array(${sql.join(
    values.map(
      ({ value, label, condition }) =>
        sql`json_build_object('value', ${value}::text, 'label', ${label}::text, 'count', (select count(*) from matches as m where ${condition}))`,
    ),
    sql`, `,
  )})`;
}

/**
 * Counts the works `filters` match by visibility, publication, collection, genre and decade
 * (drill-down: the filters narrow every facet), in one statement.
 */
export async function workFacets(
  db: Executor,
  filters: WorkFilters,
  facetLimit = DEFAULT_FACET_LIMIT,
): Promise<WorkFacets> {
  const limit = Math.min(Math.max(facetLimit, 1), MAX_FACET_LIMIT);
  const visibility = fixedFacet(
    VISIBILITIES.map((value) => ({
      value,
      label: VISIBILITY_LABELS[value],
      condition: sql`m.visibility = ${value}`,
    })),
  );
  const published = fixedFacet([
    { value: 'true', label: 'Published', condition: sql`m.published` },
    { value: 'false', label: 'Not published', condition: sql`not m.published` },
  ]);
  const statement = sql`
    with matches as materialized (
      select ${works.id} as id, ${works.visibility} as visibility, ${works.published} as published,
        ${works.yearStart} as year_start, ${works.yearEnd} as year_end
      from ${works}
      where ${workFilterCondition(db, filters) ?? sql`true`}
    )
    select json_build_object(
      'total', (select count(*) from matches),
      'facets', json_build_object(
        'visibility', ${visibility},
        'published', ${published},
        'collection', (
          select coalesce(json_agg(json_build_object('value', f.value, 'label', f.label, 'count', f.n) order by f.n desc, f.label, f.value), '[]'::json)
          from (
            select col.id::text as value, col.title as label, count(*) as n
            from matches as m
            join ${collectionWorks} as cw on cw.work_id = m.id
            join ${collections} as col on col.id = cw.collection_id
            group by col.id, col.title
            order by n desc, col.title, col.id
            limit ${limit}
          ) as f
        ),
        'genre', (
          select coalesce(json_agg(json_build_object('value', f.label, 'label', f.label, 'count', f.n) order by f.n desc, f.value), '[]'::json)
          from (
            select g.value, (array_agg(g.label order by g.n desc, g.label))[1] as label,
              sum(g.n)::int as n
            from (
              select t.value, t.label, count(*) as n
              from matches as m
              join ${workDocuments} as d on d.work_id = m.id
              cross join lateral (${sql.raw(facetTerms('genre', 'd'))}) as t
              group by t.value, t.label
            ) as g
            group by g.value
            order by n desc, g.value
            limit ${limit}
          ) as f
        ),
        'year', ${decadeFacet}
      )
    )::text as result
  `;
  const [row] = rowsOf<{ result: string }>(await db.execute(statement));
  if (row === undefined) throw new Error('work facets returned no row');
  return jsonValue(row.result) as WorkFacets;
}

/** A work's revisions, newest first, keyset-paginated before version `before`. */
export async function listWorkRevisions(
  db: Executor,
  workId: string,
  options: { readonly before?: number | undefined; readonly limit: number },
): Promise<Page<WorkRevision>> {
  const limit = Math.min(Math.max(options.limit, 1), MAX_PAGE_SIZE);
  const exists = await db.select({ id: works.id }).from(works).where(eq(works.id, workId));
  if (exists.length === 0) throw new NotFoundError('work', workId);
  const rows = await db
    .select()
    .from(workRevisions)
    .where(
      and(
        eq(workRevisions.workId, workId),
        options.before !== undefined ? lt(workRevisions.version, options.before) : undefined,
      ),
    )
    .orderBy(desc(workRevisions.version))
    .limit(limit + 1);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}
