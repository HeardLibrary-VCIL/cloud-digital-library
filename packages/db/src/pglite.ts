import { PGlite, type Extensions, type PGliteOptions } from '@electric-sql/pglite';
import { unaccent } from '@electric-sql/pglite/contrib/unaccent';
import { vector } from '@electric-sql/pglite-pgvector';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { Database } from './client.js';
import { migrateAndSeed, type MigrationReport, type Migrator } from './migrate.js';
import * as schema from './schema.js';

/**
 * PGlite (PostgreSQL 17 compiled to WebAssembly) for fast local tests of migrations,
 * repositories and handlers: real SQL, no Docker, no AWS. Not for Lambda bundles.
 */

export const migratePglite: Migrator = (db, config) =>
  migrate(db as unknown as Parameters<typeof migrate>[0], config);

export interface TestDatabase {
  readonly db: Database;
  readonly client: PGlite;
  readonly report: MigrationReport;
  close(): Promise<void>;
}

export function createPgliteDatabase<TExtensions extends Extensions = Extensions>(
  options: PGliteOptions<TExtensions> = {},
): { db: Database; client: PGlite } {
  // The migrations create the unaccent (search, ADR 0021) and vector (content embeddings,
  // ADR 0040) extensions; Aurora ships both.
  const client = new PGlite({
    ...options,
    extensions: { unaccent, vector, ...options.extensions },
  });
  return { db: drizzle(client, { schema }), client };
}

/** A fresh in-memory database with every migration applied and the coded terms loaded. */
export async function createTestDatabase<TExtensions extends Extensions = Extensions>(
  options: PGliteOptions<TExtensions> = {},
): Promise<TestDatabase> {
  const { db, client } = createPgliteDatabase(options);
  const report = await migrateAndSeed(db, migratePglite);
  return { db, client, report, close: () => client.close() };
}
