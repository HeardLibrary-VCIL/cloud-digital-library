import { auto_explain } from '@electric-sql/pglite/contrib/auto_explain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addCollectionWork, createCollection, createWork, updateWork } from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * suggestHeadings checks each candidate against the current documents (ADR 0053). Written
 * inline, the facet's value is only known per candidate, so the planner estimated thousands of
 * matches at 500k documents and read work_documents sequentially, hoping to stop early: on demo
 * /suggest?q=fol took 17 s. Since migration 0024 the check is public_document_has_heading, which
 * runs without sequential or plain index scans: the bitmap scan of the facet's GIN index is what
 * is left. auto_explain shows the plan of the statement the function runs.
 */

const actor = { username: 'cataloger' };
let t: TestDatabase;
let collectionId = '';

beforeAll(async () => {
  t = await createTestDatabase({ extensions: { auto_explain } });
  const collection = await createCollection(
    t.db,
    { slug: 'plan', title: 'Plan', visibility: 'public', published: true },
    actor,
  );
  collectionId = collection.id;
  for (const i of [1, 2, 3, 4]) {
    const created = await createWork(
      t.db,
      {
        accessionNumber: `SPLAN-${String(i)}`,
        mods: {
          titleInfo: [{ title: `Plan ${String(i)}` }],
          subject: [
            { kind: 'topic', value: 'Mountains' },
            { kind: 'geographic', value: 'Pikes Peak (Colo.)' },
          ],
          name: [{ type: 'personal', namePart: 'Folkingham, Thomas' }],
          genre: [{ value: 'photographs' }],
        },
        visibility: 'public',
      },
      actor,
    );
    await updateWork(t.db, created.id, 1, { published: true }, actor);
    await addCollectionWork(t.db, collectionId, created.id, undefined, actor);
  }
  await t.db.execute(sql`analyze`);
  await t.client.exec(`create temporary table planned_relations as
    select oid, reltuples from pg_class where relname like 'work_documents%'`);
  // Demo's size: the rows the planner expects grow, the pages it reads do not.
  await t.client.exec(`update pg_class as c set reltuples = p.reltuples * 125000
    from planned_relations as p where p.oid = c.oid`);
  // Costs that make reading the table in order cheapest, whatever this fixture's size.
  await t.client.exec(`set random_page_cost = 1000; set seq_page_cost = 0;
    set cpu_tuple_cost = 0; set cpu_operator_cost = 0;
    set plan_cache_mode = force_generic_plan`);
  await t.client.exec(`load 'auto_explain';
    set auto_explain.log_min_duration = 0;
    set auto_explain.log_nested_statements = on;
    set auto_explain.log_level = 'notice';`);
}, 60_000);

afterAll(async () => {
  await t.close();
});

async function plansOf(statement: string, params: unknown[]): Promise<string> {
  const notices: string[] = [];
  await t.client.query(statement, params, {
    onNotice: (notice) => notices.push(notice.message ?? ''),
  });
  return notices.join('\n');
}

describe('public_document_has_heading', () => {
  it('runs without sequential or plain index scans', async () => {
    const { rows } = await t.client.query<{ proconfig: string[] }>(
      `select proconfig from pg_proc where proname = 'public_document_has_heading'`,
    );
    expect(rows[0]?.proconfig).toEqual(['enable_seqscan=off', 'enable_indexscan=off']);
  });

  it('would read every document in order inline', async () => {
    const plan = await plansOf(
      `select exists (select 1 from work_documents as d
        where d.is_public and d.facet_names @> array[facet_key($1)])`,
      ['Folkingham, Thomas'],
    );
    expect(plan).toMatch(/Seq Scan on work_documents|Index Scan using work_documents_public_idx/);
    expect(plan).not.toContain('work_documents_facet_names_idx');
  });

  it.each([
    ['subject', 'Mountains', 'work_documents_facet_subjects_idx'],
    ['place', 'Pikes Peak (Colo.)', 'work_documents_facet_places_idx'],
    ['name', 'Folkingham, Thomas', 'work_documents_facet_names_idx'],
    ['genre', 'photographs', 'work_documents_facet_genres_idx'],
  ])('reads a %s through its GIN index', async (kind, value, index) => {
    const plan = await plansOf(`select public_document_has_heading($1, $2) as found`, [
      kind,
      value,
    ]);
    expect(plan).toContain(`Bitmap Index Scan on ${index}`);
    expect(plan).not.toContain('Seq Scan');
    expect(plan).not.toContain('work_documents_public_idx');
  });

  it('reads a collection through its GIN index', async () => {
    const plan = await plansOf(`select public_document_has_heading('collection', $1)`, [
      collectionId,
    ]);
    expect(plan).toContain('Bitmap Index Scan on work_documents_facet_collections_idx');
    expect(plan).not.toContain('Seq Scan on work_documents');
  });

  it('answers by key, and false for an unknown kind or a value no public work has', async () => {
    const found = async (kind: string, value: string) =>
      (
        await t.client.query<{ found: boolean }>(
          `select public_document_has_heading($1, $2) as found`,
          [kind, value],
        )
      ).rows[0]?.found;
    expect(await found('place', 'pikes peak (colo.)')).toBe(true);
    expect(await found('subject', 'Mountains.')).toBe(true);
    expect(await found('collection', collectionId)).toBe(true);
    expect(await found('subject', 'Pikes Peak (Colo.)')).toBe(false);
    expect(await found('title', 'Plan 1')).toBe(false);
    expect(await found('name', 'Nobody')).toBe(false);
  });
});
