/**
 * Local search benchmark on PGlite (PostgreSQL 17 in WebAssembly, single-threaded): seeds the
 * synthetic corpus (10k works by default) and runs the benchmark query mix, printing p50/p95.
 * `npm run bench:search -w @cdl/db [-- <works> <rounds>]`. PGlite is slower than Aurora; the
 * done-when figure for S6 comes from the integration benchmark against a deployed stage
 * (tests/integration/search-benchmark.test.ts).
 */
import { performance } from 'node:perf_hooks';
import { searchWorks } from '../src/search.js';
import { createTestDatabase } from '../src/pglite.js';
import { seedSyntheticCorpus, summarizeLatencies, syntheticQueries } from '../src/synthetic.js';

const works = Number(process.argv[2] ?? 10_000);
const rounds = Number(process.argv[3] ?? 5);

const t = await createTestDatabase();
try {
  const seedStart = performance.now();
  const corpus = await seedSyntheticCorpus(t.db, { prefix: 'bench', count: works });
  console.log(
    `seeded ${corpus.works} works (${corpus.publicWorks} public) in ${Math.round(performance.now() - seedStart)} ms`,
  );
  await t.client.exec('analyze');
  const queries = syntheticQueries(corpus.collectionIds);
  const samples: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    for (const query of queries) {
      const start = performance.now();
      const result = await searchWorks(t.db, query);
      samples.push(performance.now() - start);
      if (round === 0) console.log(`${String(result.total).padStart(6)}  ${JSON.stringify(query)}`);
    }
  }
  const summary = summarizeLatencies(samples);
  console.log(
    `search over ${corpus.publicWorks} public works: ${summary.samples} queries, ` +
      `p50 ${summary.p50.toFixed(1)} ms, p95 ${summary.p95.toFixed(1)} ms, max ${summary.max.toFixed(1)} ms`,
  );
} finally {
  await t.close();
}
