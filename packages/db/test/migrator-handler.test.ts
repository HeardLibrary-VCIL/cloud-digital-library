import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as MigrateModule from '../src/migrate.js';

const migrateAndSeed = vi.hoisted(() => {
  process.env['POWERTOOLS_LOG_LEVEL'] = 'SILENT';
  return vi.fn();
});
vi.mock('../src/migrate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MigrateModule>()),
  migrateAndSeed,
}));
const refreshBrowseFacets = vi.hoisted(() => vi.fn());
vi.mock('../src/browse-facets.js', () => ({ refreshBrowseFacets }));
const refreshSearchSuggestions = vi.hoisted(() => vi.fn());
vi.mock('../src/search-suggestions.js', () => ({ refreshSearchSuggestions }));
const rebuildStaleDocuments = vi.hoisted(() => vi.fn());
vi.mock('../src/search-documents.js', () => ({ rebuildStaleDocuments }));

const { handler } = await import('../src/lambda/migrator.js');

const ENV = {
  CDL_DB_CLUSTER_ARN: 'arn:aws:rds:us-east-1:123456789012:cluster:cdl-dev-x-aurora',
  CDL_DB_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:x',
  CDL_DB_NAME: 'cdl',
};

afterEach(() => {
  vi.unstubAllEnvs();
  migrateAndSeed.mockReset();
  refreshBrowseFacets.mockReset();
  refreshSearchSuggestions.mockReset();
  rebuildStaleDocuments.mockReset();
});

const DONE = { rebuilt: 0, remaining: 0, elapsedMs: 3 };

describe('migrator handler', () => {
  it('migrates from the folder bundled next to it and returns the report', async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    const report = { migrations: { applied: 2, total: 2, latest: 1 }, codedTerms: {} };
    migrateAndSeed.mockResolvedValue(report);

    rebuildStaleDocuments.mockResolvedValue(DONE);

    await expect(handler()).resolves.toEqual({ ...report, documents: DONE });
    const [, , folder] = migrateAndSeed.mock.calls[0] as [unknown, unknown, string];
    expect(folder).toMatch(/\/src\/lambda\/migrations$/);
    expect(refreshBrowseFacets).toHaveBeenCalledTimes(1);
    expect(refreshSearchSuggestions).toHaveBeenCalledTimes(1);
  });

  it('rebuilds stale work documents for at most three minutes after migrating (ADR 0051)', async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    const report = { migrations: { applied: 1, total: 22, latest: 1 }, codedTerms: {} };
    migrateAndSeed.mockResolvedValue(report);
    const left = { rebuilt: 360_000, remaining: 140_000, elapsedMs: 180_400 };
    rebuildStaleDocuments.mockResolvedValue(left);
    await expect(handler()).resolves.toEqual({ ...report, documents: left });
    expect(rebuildStaleDocuments).toHaveBeenCalledWith(expect.anything(), { budgetMs: 180_000 });
    expect(refreshBrowseFacets).toHaveBeenCalledTimes(1);

    // A rebuild that fails leaves documents as they were: only logged.
    rebuildStaleDocuments.mockRejectedValue(new Error('statement timeout'));
    await expect(handler()).resolves.toBe(report);
  });

  it('only rebuilds documents when asked to (npm run search:rebuild)', async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    rebuildStaleDocuments.mockResolvedValue(DONE);
    await expect(handler({ rebuild: 'documents' })).resolves.toEqual({ documents: DONE });
    expect(migrateAndSeed).not.toHaveBeenCalled();
    expect(refreshBrowseFacets).not.toHaveBeenCalled();
    expect(refreshSearchSuggestions).not.toHaveBeenCalled();
  });

  it('counts the browse facets after rebuilding the last stale documents (ADR 0054)', async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    rebuildStaleDocuments.mockResolvedValue({ rebuilt: 360_000, remaining: 140_000, elapsedMs: 1 });
    await handler({ rebuild: 'documents' });
    expect(refreshBrowseFacets).not.toHaveBeenCalled();
    expect(refreshSearchSuggestions).not.toHaveBeenCalled();
    const last = { rebuilt: 140_000, remaining: 0, elapsedMs: 1 };
    rebuildStaleDocuments.mockResolvedValue(last);
    refreshBrowseFacets.mockRejectedValue(new Error('statement timeout'));
    await expect(handler({ rebuild: 'documents' })).resolves.toEqual({ documents: last });
    expect(refreshBrowseFacets).toHaveBeenCalledTimes(1);
    // The suggestions read the rebuilt facet values too, whatever the counts did.
    expect(refreshSearchSuggestions).toHaveBeenCalledTimes(1);
  });

  it('counts the browse facets and reads the suggestions after migrating, and only logs a failure there', async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    const report = { migrations: { applied: 0, total: 2, latest: 1 }, codedTerms: {} };
    migrateAndSeed.mockResolvedValue(report);
    refreshBrowseFacets.mockRejectedValue(new Error('statement timeout'));
    await expect(handler()).resolves.toBe(report);
    // The suggestions are read even so (ADR 0053), and a failure there is only logged too.
    expect(refreshSearchSuggestions).toHaveBeenCalledTimes(1);
    refreshSearchSuggestions.mockRejectedValue(new Error('statement timeout'));
    await expect(handler()).resolves.toBe(report);
  });

  it('fails (and so fails the deployment) when migrating fails', async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    migrateAndSeed.mockRejectedValue(new Error('syntax error at or near "CREAT"'));
    await expect(handler()).rejects.toThrow('syntax error');
    expect(refreshBrowseFacets).not.toHaveBeenCalled();
  });

  it('fails fast without its Data API configuration', async () => {
    vi.stubEnv('CDL_DB_CLUSTER_ARN', '');
    await expect(handler()).rejects.toThrow('Missing environment variable CDL_DB_CLUSTER_ARN');
    expect(migrateAndSeed).not.toHaveBeenCalled();
  });
});
