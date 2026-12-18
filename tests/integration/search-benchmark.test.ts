import { createDataApiDatabase, rowsOf, type Database, type SearchRequest } from '@cdl/db';
import {
  deleteSyntheticCorpus,
  seedSyntheticCorpus,
  summarizeLatencies,
  syntheticQueries,
  type SyntheticCorpus,
} from '@cdl/db/synthetic';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S6 done-when (build plan §6.8, §6.13): search p95 on 10k synthetic works, measured on a
 * deployed stage (Aurora Serverless v2 over the Data API, the public-api Lambda, the HTTP API).
 * Requests go to the HTTP API directly, so CloudFront's cache does not flatter the numbers.
 *
 * Budgets (ADR 0021): the search itself (the `Server-Timing` the Lambda reports: one SQL
 * statement over the Data API) p95 under 300 ms; the whole request as this client sees it
 * (network, API Gateway, Lambda) p95 under 1,000 ms. The corpus is run-scoped and deleted
 * afterwards.
 */

const stage = stageUnderTest();
const WORKS = 10_000;
const ROUNDS = 5;
const SEARCH_P95_BUDGET_MS = 300;
const REQUEST_P95_BUDGET_MS = 1_000;

const prefix = `bench-${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
let db: Database;
let base: string;
let corpus: SyntheticCorpus;
/** Set before seeding, so cleanup runs even when seeding fails halfway. */
let connected = false;

function required(outputs: Record<string, string>, key: string): string {
  const value = outputs[key];
  if (value === undefined || value === '') throw new Error(`Missing stack output ${key}`);
  return value;
}

/** The query string of a search request, as a browser would send it. */
function queryString(request: SearchRequest): string {
  const params = new URLSearchParams();
  if (request.q !== undefined) params.set('q', request.q);
  for (const [facet, values] of Object.entries(request.filters ?? {})) {
    if (facet === 'year') {
      const { from, to } = values as { from: number; to: number };
      params.set('f.year', `${from}-${to}`);
    } else {
      for (const value of values as string[]) params.append(`f.${facet}`, value);
    }
  }
  if (request.sort !== undefined) params.set('sort', request.sort);
  params.set('limit', String(request.limit));
  return params.toString();
}

interface Timed {
  readonly status: number;
  readonly totalMs: number;
  readonly searchMs: number;
  readonly total: number;
}

async function timedSearch(request: SearchRequest): Promise<Timed> {
  const start = performance.now();
  const response = await fetchWithRetry(`${base}/search?${queryString(request)}`);
  const body = (await response.json()) as { total?: number };
  const totalMs = performance.now() - start;
  const timing = /search;dur=([\d.]+)/.exec(response.headers.get('server-timing') ?? '');
  return {
    status: response.status,
    totalMs,
    searchMs: Number(timing?.[1] ?? NaN),
    total: body.total ?? -1,
  };
}

beforeAll(async () => {
  const [data, api] = await Promise.all([stackOutputs(stage, 'Data'), stackOutputs(stage, 'Api')]);
  base = required(api, 'PublicApiUrl');
  db = createDataApiDatabase(
    {
      resourceArn: required(data, 'ClusterArn'),
      secretArn: required(data, 'SecretArn'),
      database: required(data, 'DatabaseName'),
    },
    { timeoutMs: 100_000, clientConfig: awsClientConfig },
  );
  connected = true;
  const start = performance.now();
  corpus = await seedSyntheticCorpus(db, { prefix, count: WORKS });
  await db.execute(sql`analyze work_documents`);
  console.info(
    `seeded ${corpus.works} works (${corpus.publicWorks} public) on ${stage} in ` +
      `${Math.round(performance.now() - start)} ms`,
  );
}, 600_000);

afterAll(async () => {
  if (connected) await deleteSyntheticCorpus(db, prefix);
}, 600_000);

describe(`search over ${WORKS} synthetic works on the deployed stage`, () => {
  it(`keeps search p95 under ${SEARCH_P95_BUDGET_MS} ms and requests under ${REQUEST_P95_BUDGET_MS} ms`, async () => {
    const queries = syntheticQueries(corpus.collectionIds);
    // Warm-up: Lambda execution environments, Aurora's buffer cache.
    for (const query of queries) expect((await timedSearch(query)).status).toBe(200);

    const samples: Timed[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const query of queries) samples.push(await timedSearch(query));
    }
    expect(samples.every((s) => s.status === 200)).toBe(true);
    const search = summarizeLatencies(samples.map((s) => s.searchMs));
    const request = summarizeLatencies(samples.map((s) => s.totalMs));
    const [counts] = rowsOf<{ public_works: number | string }>(
      await db.execute(sql`select count(*) as public_works from work_documents where is_public`),
    );
    console.info(
      JSON.stringify({
        stage,
        works: corpus.works,
        publicWorks: corpus.publicWorks,
        publicWorksInStage: Number(counts?.public_works),
        queries: queries.length,
        rounds: ROUNDS,
        searchMs: search,
        requestMs: request,
      }),
    );
    expect(search.p95).toBeLessThan(SEARCH_P95_BUDGET_MS);
    expect(request.p95).toBeLessThan(REQUEST_P95_BUDGET_MS);
    // The browse query sees at least the whole public corpus.
    const browse = samples[queries.findIndex((q) => q.q === undefined && !q.filters)];
    expect(browse?.total).toBeGreaterThanOrEqual(corpus.publicWorks);
  }, 600_000);

  it('never returns a non-public work, even at 10k', async () => {
    const response = await fetchWithRetry(`${base}/search?q=mountain&limit=100`);
    const body = (await response.json()) as { items: { id: string }[]; total: number };
    expect(body.total).toBeGreaterThan(100);
    const [check] = rowsOf<{ hidden: number | string }>(
      await db.execute(sql`
        select count(*) as hidden from work_documents
        where not is_public and work_id in (${sql.join(
          body.items.map((hit) => sql`${hit.id}::uuid`),
          sql`, `,
        )})
      `),
    );
    expect(Number(check?.hidden)).toBe(0);
  });
});
