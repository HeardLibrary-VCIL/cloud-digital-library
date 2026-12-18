import * as drizzleKitApi from 'drizzle-kit/api';
import { eq, sql } from 'drizzle-orm';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, migrateAndSeed, migrationStatus, rowsOf } from '../src/index.js';
import * as schema from '../src/schema.js';
import {
  createPgliteDatabase,
  createTestDatabase,
  migratePglite,
  type TestDatabase,
} from '../src/pglite.js';

/** drizzle-kit's API, typed locally: its bundled declarations do not resolve under ESLint. */
interface Snapshot {
  readonly id: string;
}
const drizzleKit = drizzleKitApi as unknown as {
  generateDrizzleJson(imports: Record<string, unknown>, prevId?: string): Snapshot;
  generateMigration(prev: Snapshot, cur: Snapshot): Promise<string[]>;
};

interface Journal {
  entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
}
const journal = JSON.parse(
  readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
) as Journal;

const TABLES = [
  'browse_facet_counts',
  'browse_facets',
  'coded_terms',
  'collection_works',
  'collections',
  'content_chunks',
  'content_embeddings',
  'exports',
  'file_set_derivatives',
  'file_set_steps',
  'file_sets',
  'ingest_batches',
  'ingest_rows',
  'media_transcripts',
  'metadata_import_rows',
  'metadata_imports',
  'outbox',
  'page_texts',
  'search_suggestions',
  'work_documents',
  'work_revisions',
  'works',
];

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

describe('migration files', () => {
  it('has one SQL file and one snapshot per journal entry, numbered in order', () => {
    const sqlFiles = readdirSync(MIGRATIONS_FOLDER).filter((file) => file.endsWith('.sql'));
    expect(sqlFiles).toEqual(journal.entries.map((entry) => `${entry.tag}.sql`));
    const snapshots = readdirSync(join(MIGRATIONS_FOLDER, 'meta')).filter((file) =>
      file.endsWith('_snapshot.json'),
    );
    expect(snapshots).toHaveLength(journal.entries.length);
    journal.entries.forEach((entry, index) => {
      expect(entry.idx).toBe(index);
      expect(entry.tag.startsWith(String(index).padStart(4, '0') + '_')).toBe(true);
      expect(entry.breakpoints).toBe(true);
      if (index > 0) expect(entry.when).toBeGreaterThan(journal.entries[index - 1]?.when ?? 0);
    });
  });

  it('matches src/schema.ts (run `npm run db:generate -w @cdl/db` after schema changes)', async () => {
    const latest = journal.entries.at(-1);
    const snapshot = JSON.parse(
      readFileSync(
        join(MIGRATIONS_FOLDER, 'meta', `${String(latest?.idx).padStart(4, '0')}_snapshot.json`),
        'utf8',
      ),
    ) as Snapshot;
    const current = drizzleKit.generateDrizzleJson(schema, snapshot.id);
    expect(await drizzleKit.generateMigration(snapshot, current)).toEqual([]);
  });
});

describe('migrating an empty database', () => {
  it('applies every migration and loads every coded-term scheme', () => {
    expect(t.report.migrations).toEqual({
      applied: journal.entries.length,
      total: journal.entries.length,
      latest: journal.entries.at(-1)?.when,
    });
    expect(t.report.codedTerms).toEqual({
      rights_statement: { inserted: 12, updated: 0, deprecated: 0, unchanged: 0 },
      license: { inserted: 8, updated: 0, deprecated: 0, unchanged: 0 },
      marc_relator: { inserted: 305, updated: 0, deprecated: 0, unchanged: 0 },
    });
  });

  it('creates exactly the schema tables in public', async () => {
    const result = await t.db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public' order by table_name`,
    );
    expect(rowsOf<{ table_name: string }>(result).map((row) => row.table_name)).toEqual(TABLES);
  });

  it('is a no-op when run again', async () => {
    const again = await migrateAndSeed(t.db, migratePglite);
    expect(again.migrations.applied).toBe(0);
    expect(again.migrations.total).toBe(journal.entries.length);
    for (const result of Object.values(again.codedTerms)) {
      expect(result.inserted + result.updated + result.deprecated).toBe(0);
    }
  });

  it('reports an empty journal before the first run', async () => {
    const fresh = await createTestDatabase();
    try {
      await fresh.client.exec('drop schema drizzle cascade');
      expect(await migrationStatus(fresh.db)).toEqual({ count: 0, latest: null });
    } finally {
      await fresh.close();
    }
  });
});

describe('uuid_generate_v7()', () => {
  it('returns time-ordered version-7 UUIDs carrying the current Unix time in ms', async () => {
    const before = Date.now();
    const result = await t.db.execute(
      sql`select uuid_generate_v7()::text as id from generate_series(1, 50)`,
    );
    const after = Date.now();
    const ids = rowsOf<{ id: string }>(result).map((row) => row.id);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const ms = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
      expect(ms).toBeGreaterThanOrEqual(before - 1);
      expect(ms).toBeLessThanOrEqual(after + 1);
    }
    const sortedByTime = [...ids].sort((a, b) => a.slice(0, 13).localeCompare(b.slice(0, 13)));
    expect(sortedByTime.map((id) => id.slice(0, 13))).toEqual(ids.map((id) => id.slice(0, 13)));
  });
});

/** Drizzle wraps driver errors; the Postgres message is on `cause`. */
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { cause?: { message?: string } }).cause?.message ?? error);
  }
  throw new Error('expected the query to fail');
}

describe('constraints', () => {
  async function insertWork(accessionNumber: string) {
    const [work] = await t.db
      .insert(schema.works)
      .values({ accessionNumber, profileVersion: '0' })
      .returning();
    if (!work) throw new Error('no work');
    return work;
  }

  it('defaults new works to private, unpublished, version 1, with a v7 id', async () => {
    const work = await insertWork('c-defaults');
    expect(work).toMatchObject({
      workType: 'image',
      visibility: 'private',
      published: false,
      version: 1,
      mods: {},
    });
    expect(work.id).toMatch(/^[0-9a-f-]{14}7/);
    expect(work.createdAt).toBeInstanceOf(Date);
  });

  it('keeps work and file-set accession numbers unique', async () => {
    await insertWork('c-unique');
    expect(await failure(insertWork('c-unique'))).toMatch(/works_accession_number_unique/);
  });

  it('rejects values outside the closed vocabularies and malformed digests', async () => {
    const work = await insertWork('c-checks');
    expect(
      await failure(
        t.db.execute(sql`update works set visibility = 'secret' where id = ${work.id}`),
      ),
    ).toMatch(/works_visibility_check/);
    expect(
      await failure(
        t.db.insert(schema.fileSets).values({
          workId: work.id,
          role: 'A',
          rank: 0,
          accessionNumber: 'c-checks-1',
          sha256: 'XYZ',
        }),
      ),
    ).toMatch(/file_sets_sha256_check/);
    expect(
      await failure(
        t.db.execute(sql`insert into collections (slug, title) values ('Not A Slug', 'x')`),
      ),
    ).toMatch(/collections_slug_check/);
    expect(
      await failure(
        t.db
          .insert(schema.workDocuments)
          .values({ workId: work.id, doc: {}, yearStart: 1900, yearEnd: 1800 }),
      ),
    ).toMatch(/work_documents_year_range_check/);
  });

  it('cascades a work delete to its dependants and nulls references to it', async () => {
    const work = await insertWork('c-cascade');
    const [fileSet] = await t.db
      .insert(schema.fileSets)
      .values({ workId: work.id, role: 'A', rank: 0, accessionNumber: 'c-cascade-1' })
      .returning();
    if (!fileSet) throw new Error('no file set');
    await t.db
      .update(schema.works)
      .set({ representativeFileSetId: fileSet.id })
      .where(eq(schema.works.id, work.id));
    await t.db.insert(schema.fileSetSteps).values({ fileSetId: fileSet.id, step: 'mime' });
    await t.db.insert(schema.workRevisions).values({ workId: work.id, version: 1, snapshot: {} });
    await t.db.insert(schema.workDocuments).values({ workId: work.id, doc: {} });
    const [collection] = await t.db
      .insert(schema.collections)
      .values({ slug: 'c-cascade', title: 'Cascade', representativeWorkId: work.id })
      .returning();
    if (!collection) throw new Error('no collection');
    await t.db
      .insert(schema.collectionWorks)
      .values({ collectionId: collection.id, workId: work.id, position: 0 });
    const [batch] = await t.db.insert(schema.ingestBatches).values({}).returning();
    if (!batch) throw new Error('no batch');
    await t.db.insert(schema.ingestRows).values({
      batchId: batch.id,
      rowNumber: 2,
      data: { cells: {} },
      workId: work.id,
      fileSetId: fileSet.id,
    });

    await t.db.delete(schema.works).where(eq(schema.works.id, work.id));

    for (const table of [
      schema.fileSets,
      schema.fileSetSteps,
      schema.workRevisions,
      schema.workDocuments,
      schema.collectionWorks,
    ]) {
      const rows = await t.db.select().from(table);
      expect(rows.filter((row) => JSON.stringify(row).includes(work.id))).toEqual([]);
    }
    const [after] = await t.db
      .select()
      .from(schema.collections)
      .where(eq(schema.collections.id, collection.id));
    expect(after?.representativeWorkId).toBeNull();
    const [row] = await t.db
      .select()
      .from(schema.ingestRows)
      .where(eq(schema.ingestRows.batchId, batch.id));
    expect(row).toMatchObject({ workId: null, fileSetId: null });
  });

  it('numbers outbox events in commit order and indexes the pending ones', async () => {
    const aggregateId = '0190a5b4-7b6e-7000-8000-000000000000';
    const events = await t.db
      .insert(schema.outbox)
      .values([
        { aggregate: 'work', aggregateId, eventType: 'work.changed', payload: {} },
        { aggregate: 'work', aggregateId, eventType: 'work.changed', payload: {} },
      ])
      .returning({ id: schema.outbox.id });
    expect(events[1]?.id).toBe((events[0]?.id ?? 0) + 1);
    const indexes = await t.db.execute(
      sql`select indexdef from pg_indexes where indexname = 'outbox_pending_idx'`,
    );
    expect(rowsOf<{ indexdef: string }>(indexes)[0]?.indexdef).toMatch(/WHERE \(done_at IS NULL\)/);
  });
});

describe('pgvector (content embeddings, S14a, ADR 0040)', () => {
  it('is installed by the migrations, with halfvec and the HNSW operator classes', async () => {
    const [extension] = rowsOf<{ extversion: string }>(
      await t.db.execute(sql`select extversion from pg_extension where extname = 'vector'`),
    );
    expect(extension?.extversion).toMatch(/^0\.(8|9)\./);
    const [distance] = rowsOf<{ d: number }>(
      await t.db.execute(sql`select ('[1,0]'::halfvec(2) <=> '[0,1]'::halfvec(2))::float8 as d`),
    );
    expect(distance?.d).toBe(1);
  });

  it('indexes Nova image vectors with a partial HNSW index on the 1,024-d cast', async () => {
    const [index] = rowsOf<{ indexdef: string }>(
      await t.db.execute(
        sql`select indexdef from pg_indexes where indexname = 'content_embeddings_image_nova_mme_1024_hnsw'`,
      ),
    );
    expect(index?.indexdef).toMatch(/USING hnsw .*halfvec\(1024\).*halfvec_cosine_ops/);
    expect(index?.indexdef).toMatch(/kind = 'image'.*model = 'nova-mme-1024'/);
  });

  it('runs nearest_public_images with iterative scans on', async () => {
    const [config] = rowsOf<{ proconfig: string[] | string }>(
      await t.db.execute(
        sql`select proconfig from pg_proc where proname = 'nearest_public_images'`,
      ),
    );
    expect(String(config?.proconfig)).toContain('hnsw.iterative_scan=relaxed_order');
  });

  // Aurora's admin is rds_superuser, not a superuser: before pgvector's library is loaded in
  // the session, naming hnsw.iterative_scan in a function's SET clause is denied (demo,
  // 2026-10-27). For each migration that does, a copy of the database without what it creates,
  // opened anew, runs it as such a role.
  const HNSW_SETTING_MIGRATIONS = readdirSync(MIGRATIONS_FOLDER).filter(
    (file) =>
      file.endsWith('.sql') &&
      readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8').includes('SET hnsw.'),
  );

  it('sets hnsw parameters in functions of 0012 and later only', () => {
    expect(HNSW_SETTING_MIGRATIONS).toEqual(
      expect.arrayContaining([
        '0012_image_search.sql',
        '0013_image_search_pages.sql',
        '0014_image_search_3072.sql',
        '0015_image_search_dynamic.sql',
        '0017_image_search_ef_search_800.sql',
      ]),
    );
  });

  it.each(HNSW_SETTING_MIGRATIONS.filter((file) => file >= '0012'))(
    'runs %s in a fresh session as a non-superuser, as on Aurora',
    async (file) => {
      const text = readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8');
      const functions = [...text.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (\w+)/g)].map(
        (m) => m[1] ?? '',
      );
      // The database as Aurora has it before this migration: the earlier migrations applied,
      // their tables and functions owned by the (non-superuser) admin role that ran them.
      const earlier = mkdtempSync(join(tmpdir(), 'cdl-migrations-'));
      mkdirSync(join(earlier, 'meta'));
      const entries = journal.entries.filter((entry) => `${entry.tag}.sql` < file);
      for (const entry of entries) {
        copyFileSync(
          join(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
          join(earlier, `${entry.tag}.sql`),
        );
      }
      writeFileSync(
        join(earlier, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries }),
      );
      const source = createPgliteDatabase();
      await migrateAndSeed(source.db, migratePglite, earlier);
      rmSync(earlier, { recursive: true });
      await source.client
        .exec(`create role migrator nosuperuser; grant create on schema public to migrator;
        do $$ declare r regclass; begin
          for r in select c.oid from pg_class as c
            where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
          loop execute format('alter table %s owner to migrator', r); end loop;
        end $$;
        do $$ declare f regprocedure; begin
          for f in select p.oid from pg_proc as p
            where p.pronamespace = 'public'::regnamespace
              and not exists (select 1 from pg_depend as d where d.objid = p.oid and d.deptype = 'e')
          loop execute format('alter function %s owner to migrator', f); end loop;
        end $$;`);
      const copy = await source.client.dumpDataDir('none');
      await source.client.close();
      const statements = text
        .split('--> statement-breakpoint')
        .map((statement) => statement.trim());
      const fresh = async () => {
        const { client } = createPgliteDatabase({ loadDataDir: copy });
        await client.exec('set role migrator');
        return client;
      };
      const fixed = await fresh();
      try {
        for (const statement of statements) await fixed.exec(statement);
        for (const name of functions) {
          expect(
            (await fixed.query('select 1 from pg_proc where proname = $1', [name])).rows,
          ).toHaveLength(1);
        }
      } finally {
        await fixed.close();
      }
      // Without its first statement, which loads the library, a function created before
      // anything else loads it (0012, 0013, 0015; 0014's index loads it first) is refused.
      // (0017 only alters settings, which PostgreSQL accepts either way; it loads it too.)
      expect(statements[0]).toMatch(/^SELECT '\[0\]'::vector;$/m);
      if (!/CREATE (OR REPLACE )?FUNCTION/.test(statements[1] ?? '')) return;
      const unfixed = await fresh();
      try {
        await expect(unfixed.exec(statements.slice(1).join(';\n'))).rejects.toThrow(
          /permission denied to set parameter "hnsw.iterative_scan"/,
        );
      } finally {
        await unfixed.close();
      }
    },
  );
});
