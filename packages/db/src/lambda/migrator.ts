import { Logger } from '@aws-lambda-powertools/logger';
import { migrate } from 'drizzle-orm/aws-data-api/pg/migrator';
import { fileURLToPath } from 'node:url';
import { refreshBrowseFacets } from '../browse-facets.js';
import { createDataApiDatabase, dataApiConfigFromEnv } from '../client.js';
import { migrateAndSeed, type MigrationReport, type Migrator } from '../migrate.js';
import { rebuildStaleDocuments, type RebuildProgress } from '../search-documents.js';
import { refreshSearchSuggestions } from '../search-suggestions.js';

/**
 * Migrator Lambda, invoked by a CDK Trigger during every deploy that changes it (build plan
 * §6.4): applies pending SQL migrations over the Data API in one transaction, then syncs the
 * coded-term seeds. Throwing fails the deployment, so a broken migration never goes live. Then
 * it rebuilds the work documents an older search analyzer built, in chunks, for at most
 * REBUILD_BUDGET_MS (ADR 0051), counts the browse facets (ADR 0046) and reads the suggestions
 * while typing (ADR 0053), so a new stage or a migration that changed documents starts with
 * current counts and suggestions; a failure in any is only logged (documents stay searchable
 * as they were; browse counts live, and suggestions as they were, until the next refresh).
 *
 * `{ "rebuild": "documents" }` only rebuilds documents, for the same budget, and says how many
 * are left: `npm run search:rebuild` invokes it until none are (demo's ~500k works take more
 * than one budget). The call that rebuilds the last of them counts the browse facets again, as
 * the facet values the rebuild changed (ADR 0054) are not announced to the refresher;
 * the suggestions, which read them, are read again too.
 */

const logger = new Logger();

/** The bundling step copies packages/db/migrations next to the handler. */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));

const migrateDataApi: Migrator = (db, config) =>
  migrate(db as unknown as Parameters<typeof migrate>[0], config);

/**
 * How long the handler rebuilds documents: with the migrations (seconds) and the browse counts
 * (about 3 s at 200k works) it stays well inside the function's and the trigger's 5 minutes.
 */
export const REBUILD_BUDGET_MS = 180_000;

export interface MigratorEvent {
  /** Only rebuild stale work documents (`npm run search:rebuild`). */
  readonly rebuild?: 'documents';
}

export interface MigratorReport extends MigrationReport {
  /** The documents rebuilt; absent when the rebuild failed (it is logged). */
  readonly documents?: RebuildProgress;
}

async function rebuild(db: Parameters<typeof rebuildStaleDocuments>[0]): Promise<RebuildProgress> {
  const progress = await rebuildStaleDocuments(db, { budgetMs: REBUILD_BUDGET_MS });
  if (progress.remaining > 0) {
    logger.warn('Work documents left to rebuild: run npm run search:rebuild', { ...progress });
  } else {
    logger.info('Work documents rebuilt', { ...progress });
  }
  return progress;
}

/**
 * Counts the browse facets (ADR 0046) and reads the suggestions (ADR 0053) again; a failure is
 * only logged (browse counts live, and suggestions as they were, until the next refresh).
 */
async function refresh(db: Parameters<typeof refreshBrowseFacets>[0]): Promise<void> {
  try {
    logger.info('Browse facets refreshed', { ...(await refreshBrowseFacets(db)) });
  } catch (error) {
    logger.warn('Browse facets refresh failed', error as Error);
  }
  try {
    logger.info('Search suggestions refreshed', { ...(await refreshSearchSuggestions(db)) });
  } catch (error) {
    logger.warn('Search suggestions refresh failed', error as Error);
  }
}

export async function handler(
  event: MigratorEvent | null = null,
): Promise<MigratorReport | { readonly documents: RebuildProgress }> {
  // A fresh cluster may still be resuming from auto-pause: allow up to two minutes.
  const db = createDataApiDatabase(dataApiConfigFromEnv(), { timeoutMs: 120_000 });
  if (event?.rebuild === 'documents') {
    const documents = await rebuild(db);
    if (documents.rebuilt > 0 && documents.remaining === 0) await refresh(db);
    return { documents };
  }
  let report: MigrationReport;
  try {
    report = await migrateAndSeed(db, migrateDataApi, MIGRATIONS_FOLDER);
    logger.info('Migrations and seeds applied', { report });
  } catch (error) {
    logger.error('Migration failed', error as Error);
    throw error;
  }
  let documents: RebuildProgress | undefined;
  try {
    documents = await rebuild(db);
  } catch (error) {
    logger.warn('Work document rebuild failed', error as Error);
  }
  await refresh(db);
  return documents !== undefined ? { ...report, documents } : report;
}
