import { sql } from 'drizzle-orm';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowsOf, searchWorks, type SearchResult } from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';
import {
  seedSyntheticCorpus,
  summarizeLatencies,
  syntheticQueries,
  type SyntheticCorpus,
} from '../src/synthetic.js';

/**
 * The search benchmark on 10k synthetic works (build plan §6.8), locally on PGlite. PGlite is a
 * single-threaded WebAssembly build, slower than Aurora, so this is a regression guard with a
 * generous bound; the done-when p95 is measured on a deployed stage by
 * tests/integration/search-benchmark.test.ts.
 */

const WORKS = 10_000;
const ROUNDS = 3;
/** Measured ≈50 ms p95 on a laptop; 10x headroom so slow CI machines do not flake. */
const LOCAL_P95_BUDGET_MS = 500;

let t: TestDatabase;
let corpus: SyntheticCorpus;
beforeAll(async () => {
  t = await createTestDatabase();
  corpus = await seedSyntheticCorpus(t.db, { prefix: 'bench', count: WORKS });
  await t.client.exec('analyze');
}, 120_000);
afterAll(async () => {
  await t.close();
});

describe(`search over ${WORKS} synthetic works (PGlite)`, () => {
  it('seeds the corpus with a realistic share of non-public works', () => {
    expect(corpus.works).toBe(WORKS);
    expect(corpus.publicWorks / WORKS).toBeGreaterThan(0.8);
    expect(corpus.publicWorks / WORKS).toBeLessThan(0.9);
  });

  it(`answers the query mix with p95 under ${LOCAL_P95_BUDGET_MS} ms`, async () => {
    const queries = syntheticQueries(corpus.collectionIds);
    const samples: number[] = [];
    const results: SearchResult[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const query of queries) {
        const start = performance.now();
        results.push(await searchWorks(t.db, query));
        samples.push(performance.now() - start);
      }
    }
    const summary = summarizeLatencies(samples);
    console.info(
      `PGlite search, ${corpus.publicWorks} public works, ${summary.samples} queries: ` +
        `p50 ${summary.p50.toFixed(1)} ms, p95 ${summary.p95.toFixed(1)} ms`,
    );
    expect(summary.p95).toBeLessThan(LOCAL_P95_BUDGET_MS);
    // The mix exercises small and large result sets.
    const totals = results.slice(0, queries.length).map((r) => r.total);
    expect(Math.max(...totals)).toBe(corpus.publicWorks);
    expect(totals.some((total) => total > 0 && total < 50)).toBe(true);
  }, 120_000);

  it('returns only public works and counts them exactly', async () => {
    const result = await searchWorks(t.db, { q: 'mountain', limit: 100 });
    const ids = sql.join(
      result.hits.map((hit) => sql`${hit.id}::uuid`),
      sql`, `,
    );
    const [check] = rowsOf<{ hidden: number | string }>(
      await t.db.execute(
        sql`select count(*) as hidden from work_documents where work_id in (${ids}) and not is_public`,
      ),
    );
    expect(Number(check?.hidden)).toBe(0);
    const [expected] = rowsOf<{ n: number | string }>(
      await t.db.execute(sql`
        select count(*) as n from work_documents
        where is_public and search @@ websearch_to_tsquery('cdl_english', 'mountain')
      `),
    );
    expect(result.total).toBe(Number(expected?.n));
    expect(result.total).toBeGreaterThan(100);
  });
});
