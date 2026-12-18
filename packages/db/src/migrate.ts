import { count, desc, sql } from 'drizzle-orm';
import { bigint, pgSchema, serial, text } from 'drizzle-orm/pg-core';
import { fileURLToPath } from 'node:url';
import { rowsOf, type Database } from './client.js';
import { syncCodedTerms, type SyncResult } from './coded-terms.js';
import { CODED_TERM_SEEDS } from './seeds/index.js';
import type { CodedTermScheme } from './schema.js';

/** Where drizzle's migrator records applied migrations (its defaults, made explicit). */
export const MIGRATIONS_SCHEMA = 'drizzle';
export const MIGRATIONS_TABLE = '__drizzle_migrations';

const appliedMigrations = pgSchema(MIGRATIONS_SCHEMA).table(MIGRATIONS_TABLE, {
  id: serial('id').primaryKey(),
  hash: text('hash').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }),
});

/** The SQL migrations shipped with this package (the Lambda bundle copies them next to it). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));

/** A driver-specific drizzle migrator: `drizzle-orm/aws-data-api/pg/migrator` or `.../pglite/migrator`. */
export type Migrator = (
  db: Database,
  config: { migrationsFolder: string; migrationsSchema: string; migrationsTable: string },
) => Promise<void>;

export interface MigrationStatus {
  /** Number of migrations recorded as applied. */
  readonly count: number;
  /** `when` (journal folder millis) of the newest applied migration. */
  readonly latest: number | null;
}

/** Reads the migration journal; `count: 0` when no migration has ever run. */
export async function migrationStatus(db: Database): Promise<MigrationStatus> {
  const qualified = `${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`;
  const exists = await db.execute(sql`select to_regclass(${qualified}) is not null as present`);
  if (!rowsOf<{ present: boolean }>(exists)[0]?.present) {
    return { count: 0, latest: null };
  }
  const [total] = await db.select({ value: count() }).from(appliedMigrations);
  const [newest] = await db
    .select({ createdAt: appliedMigrations.createdAt })
    .from(appliedMigrations)
    .orderBy(desc(appliedMigrations.createdAt))
    .limit(1);
  return { count: total?.value ?? 0, latest: newest?.createdAt ?? null };
}

export interface MigrationReport {
  readonly migrations: {
    readonly applied: number;
    readonly total: number;
    readonly latest: number | null;
  };
  readonly codedTerms: Readonly<Record<CodedTermScheme, SyncResult>>;
}

/**
 * Applies pending migrations (all in one transaction, drizzle's behaviour) and then loads the
 * coded-term seeds. Idempotent: a second run applies nothing and writes nothing.
 */
export async function migrateAndSeed(
  db: Database,
  migrate: Migrator,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<MigrationReport> {
  const before = await migrationStatus(db);
  await migrate(db, {
    migrationsFolder,
    migrationsSchema: MIGRATIONS_SCHEMA,
    migrationsTable: MIGRATIONS_TABLE,
  });
  const after = await migrationStatus(db);

  const codedTerms = {} as Record<CodedTermScheme, SyncResult>;
  for (const seed of CODED_TERM_SEEDS) {
    codedTerms[seed.scheme] = await syncCodedTerms(db, seed);
  }
  return {
    migrations: { applied: after.count - before.count, total: after.count, latest: after.latest },
    codedTerms,
  };
}
