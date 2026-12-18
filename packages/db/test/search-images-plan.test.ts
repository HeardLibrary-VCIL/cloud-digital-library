import { auto_explain } from '@electric-sql/pglite/contrib/auto_explain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWork, fileSets, updateWork, vectorLiteral } from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * The image search functions use their model's HNSW index (migration 0015, ADR 0043). The SQL
 * versions (0013, 0014) filtered with `@> ARRAY(SELECT ...)`, which the planner estimates at one
 * row, so it scanned every public image exactly; at 500k images a search took 2.4 s.
 * auto_explain shows the plan of the statement the function runs. `k` is search's 200.
 *
 * With ef_search 800 (migration 0017, ADR 0045) the index must still win at 200k and 500k images,
 * unfiltered and with a filter most works pass. These are estimates from scaled statistics, not
 * demo's real table and index sizes: on demo at 200k, ef_search 400 tipped the planner to an
 * exact scan that this fixture does not reproduce, so a change of size or setting still needs an
 * EXPLAIN on the stage (ADR 0045).
 *
 * Since migration 0019 (ADR 0048) the functions run with enable_seqscan off, so the exact scan
 * of every image is never chosen, whatever the sizes make of the estimates; a selective filter
 * keeps its exact plan over the matching works, which needs no sequential scan.
 */

const IMAGES = 200;
const actor = { username: 'cataloger' };
let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase({ extensions: { auto_explain } });
  const works: string[] = [];
  for (const i of [1, 2, 3, 4]) {
    const created = await createWork(
      t.db,
      {
        accessionNumber: `PLAN-${String(i)}`,
        mods: { titleInfo: [{ title: `Plan ${String(i)}` }], genre: [{ value: 'photographs' }] },
        visibility: 'public',
      },
      actor,
    );
    await updateWork(t.db, created.id, 1, { published: true }, actor);
    works.push(created.id);
  }
  await t.db.insert(fileSets).values(
    Array.from({ length: IMAGES }, (_, i) => ({
      workId: works[i % works.length] ?? '',
      role: 'A' as const,
      rank: i + 1,
      accessionNumber: `PLAN-IMG-${String(i)}`,
      mediaKind: 'image' as const,
      status: 'complete' as const,
      sha256: i.toString(16).padStart(64, 'b'),
      pyramidKey: `pyramids/plan-${String(i)}.tif`,
      width: 1000,
      height: 1500,
    })),
  );
  // Random 3,072-d vectors, one per page, the dimension seeded from the page so rows differ.
  await t.db.execute(sql`
    insert into content_embeddings (work_id, file_set_id, kind, model, recipe, content_hash, embedding)
    select fs.work_id, fs.id, 'image', 'nova-mme-3072', 'test', fs.sha256,
      (select array_agg(random() - 0.5) from generate_series(1, 3072) as g where g > 0 * fs.rank)::halfvec
    from file_sets as fs where fs.accession_number like 'PLAN-IMG-%'`);
  await t.db.execute(sql`analyze`);
  // The planner weighs the index against an exact scan by table statistics: tests below scale
  // the row counts to demo's at 200k images and to 500k (`scaleTo`). The SQL version (0014) is
  // planned at 500k as a nested loop over works and every image, without the index.
  await t.client.exec(`create temporary table planned_relations as
    select oid, reltuples from pg_class
    where relname in ('content_embeddings', 'content_embeddings_image_nova_mme_3072_hnsw',
      'work_documents', 'work_documents_pkey', 'content_embeddings_work_id_idx', 'file_sets')`);
  // Aurora plans parallel exact scans (2 workers per gather); PGlite's default is none.
  await t.client.exec(`load 'auto_explain';
    set auto_explain.log_min_duration = 0;
    set max_parallel_workers_per_gather = 2;
    set auto_explain.log_nested_statements = on;
    set auto_explain.log_level = 'notice';`);
  // Building the HNSW index over 3,072-d rows takes seconds in WebAssembly.
}, 120_000);

afterAll(async () => {
  await t.close();
});

/**
 * Statistics of a library with `images` images, works in the same ratio. PostgreSQL reads
 * a table's size from its files and its density from `reltuples / relpages`, so this scales the
 * density: the rows the planner expects grow, the pages it reads do not.
 */
async function scaleTo(images: number): Promise<void> {
  await t.client.exec(`update pg_class as c set reltuples = p.reltuples * ${String(images / IMAGES)}
    from planned_relations as p where p.oid = c.oid`);
}

const QUERY = vectorLiteral(Array.from({ length: 3072 }, (_, i) => (i === 0 ? 1 : 0)));

async function planOf(filters: object): Promise<string> {
  const notices: string[] = [];
  await t.client.query(
    'select * from nearest_public_image_matches_3072($1::halfvec(3072), 200, $2::jsonb)',
    [QUERY, JSON.stringify(filters)],
    { onNotice: (notice) => notices.push(notice.message ?? '') },
  );
  // The search statement's plan, not those of the statements that build it.
  return notices.filter((plan) => plan.includes('CTE candidates')).join('\n');
}

describe.each([
  ['200k', 200_000],
  ['500k', 500_000],
])('nearest_public_image_matches_3072 plans at %s images', (_, images) => {
  beforeAll(async () => {
    await scaleTo(images);
  });

  it('uses the HNSW index without filters', async () => {
    expect(await planOf({})).toContain(
      'Index Scan using content_embeddings_image_nova_mme_3072_hnsw',
    );
  });

  it('uses the HNSW index with a filter most works pass', async () => {
    const plan = await planOf({ genre: ['photographs'] });
    expect(plan).toContain(`(facet_genres @> '{photographs}'::text[])`);
    expect(plan).toContain('Index Scan using content_embeddings_image_nova_mme_3072_hnsw');
  });

  it("reads a rare filter's works through its GIN index, then their images, without HNSW", async () => {
    // Two values no work has: estimated at about one work, like one collector's few hundred.
    const plan = await planOf({ genre: ['daguerreotypes', 'tintypes'] });
    expect(plan).toContain('Bitmap Index Scan on work_documents_facet_genres_idx');
    expect(plan).toContain('Index Scan using content_embeddings_work_id_idx');
    expect(plan).not.toContain('content_embeddings_image_nova_mme_3072_hnsw');
    expect(plan).not.toContain('Seq Scan');
  });

  it('writes the filters as literals, not subqueries', async () => {
    const plan = await planOf({ genre: ['photographs'], year: { from: 1850, to: 1950 } });
    expect(plan).toContain(`(facet_genres @> '{photographs}'::text[])`);
    expect(plan).toContain('(COALESCE(year_start, 1950) <= 1950)');
    expect(plan).not.toContain('InitPlan');
    expect(plan).not.toContain('facet_subjects');
  });
});

/**
 * The trap the pin removes (ADR 0048). This fixture's tables are too small for the planner to
 * prefer an exact scan by itself, so costs set for the session (the function does not set them)
 * make sequential reads free and random ones dear: the function's statement, run outside it,
 * then reads every image and sorts them; the function still reads the HNSW index.
 */
describe('nearest_public_image_matches_3072 pinned to the HNSW index', () => {
  const COSTS = {
    random_page_cost: '1000',
    seq_page_cost: '0',
    cpu_tuple_cost: '0',
    cpu_operator_cost: '0',
    parallel_setup_cost: '0',
    parallel_tuple_cost: '0',
  };

  beforeAll(async () => {
    await scaleTo(500_000);
    for (const [name, value] of Object.entries(COSTS))
      await t.client.exec(`set ${name} = ${value}`);
  });

  afterAll(async () => {
    for (const name of Object.keys(COSTS)) await t.client.exec(`reset ${name}`);
  });

  it('would scan every image exactly without the pin', async () => {
    await t.client.exec(`set hnsw.iterative_scan = 'relaxed_order'; set hnsw.ef_search = 800`);
    try {
      const { rows } = await t.client.query<{ 'QUERY PLAN': string }>(
        `explain select e.work_id from content_embeddings as e
          join work_documents as d on d.work_id = e.work_id
          where e.kind = 'image' and e.model = 'nova-mme-3072' and e.embedding is not null
            and d.is_public
          order by e.embedding::halfvec(3072) <=> $1 limit 200`,
        [QUERY],
      );
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      expect(plan).toContain('Seq Scan on content_embeddings');
      expect(plan).not.toContain('content_embeddings_image_nova_mme_3072_hnsw');
    } finally {
      await t.client.exec('reset hnsw.iterative_scan; reset hnsw.ef_search');
    }
  });

  it.each([
    ['without filters', {}],
    ['with a filter most works pass', { genre: ['photographs'] }],
  ])('uses the HNSW index %s', async (_, filters) => {
    const plan = await planOf(filters);
    expect(plan).toContain('Index Scan using content_embeddings_image_nova_mme_3072_hnsw');
    expect(plan).not.toContain('Seq Scan');
  });
});
