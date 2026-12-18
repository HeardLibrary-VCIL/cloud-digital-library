import { createBatch, MAX_BULK_WORK_IDS, outbox, rowsOf } from '@cdl/db';
import { gt, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeCursor } from '../src/http.js';
import {
  createTestApi,
  expectResponse,
  MISSING_ID,
  RECORD,
  USERS,
  type TestApi,
} from './support.js';

interface BulkBody {
  matched: number;
  changed: number;
  missing: string[];
  nextCursor: string | null;
}

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api.close();
});

const editor = () => api.as(USERS.editor);

let unique = 0;

/** `n` public works created in SQL, in id order. */
async function seedWorks(n: number): Promise<string[]> {
  const prefix = `API-BULK-${(unique += 1)}`;
  const rows = rowsOf<{ id: string }>(
    await api.db.execute(sql`
      insert into works (accession_number, mods, profile_version, visibility)
      select ${prefix} || '-' || g, ${JSON.stringify(RECORD)}::jsonb, '1', 'public'
      from generate_series(1, ${n}) as g
      returning id`),
  );
  return rows.map((row) => row.id).sort();
}

async function batchOf(workIds: readonly string[]): Promise<string> {
  const { batch } = await createBatch(api.db, { label: 'bulk' }, { username: 'ed' });
  await api.db.execute(sql`
    insert into ingest_rows (batch_id, row_number, status, data, work_id)
    select ${batch.id}::uuid, 1 + g.n, 'completed', '{"cells":{}}'::jsonb, g.id::uuid
    from jsonb_array_elements_text(${JSON.stringify(workIds)}::jsonb) with ordinality as g(id, n)`);
  return batch.id;
}

async function post(path: string, body: unknown, status = 200, claims = USERS.editor) {
  return expectResponse<BulkBody>(
    await api.as(claims).request('POST', path, { body }),
    'POST',
    path,
    status,
  );
}

async function published(ids: readonly string[]): Promise<number> {
  const [row] = rowsOf<{ n: number }>(
    await api.db.execute(sql`
      select count(*)::int as n from works where published
        and id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`),
  );
  return row?.n ?? 0;
}

describe('POST /works/publish and /works/unpublish', () => {
  it('needs the editor role', async () => {
    const [id] = await seedWorks(1);
    const body = { workIds: [id] };
    await post('/works/publish', body, 403, USERS.viewer);
    await post('/works/unpublish', body, 403, USERS.none);
    await expectResponse(
      await api.as(undefined).request('POST', '/works/publish', { body }),
      'POST',
      '/works/publish',
      401,
    );
    expect(await published([id ?? ''])).toBe(0);
  });

  it('validates the selection', async () => {
    const [id] = await seedWorks(1);
    await post('/works/publish', {}, 400);
    await post('/works/publish', { workIds: [] }, 400);
    await post('/works/publish', { workIds: [id], batchId: MISSING_ID }, 400);
    await post('/works/publish', { workIds: ['not-a-uuid'] }, 400);
    const tooMany = Array.from({ length: MAX_BULK_WORK_IDS + 1 }, () => MISSING_ID);
    await post('/works/publish', { workIds: tooMany }, 400);
    const bad = await expectResponse<{ type: string }>(
      await editor().request('POST', '/works/publish', {
        body: { workIds: [id], cursor: 'nonsense' },
      }),
      'POST',
      '/works/publish',
      400,
    );
    expect(bad.type).toBe('urn:cdl:problem:bad-request');
    await post('/works/publish', { batchId: MISSING_ID }, 404);
  });

  it('publishes named works, reports missing ids, replays as a no-op and unpublishes', async () => {
    const ids = await seedWorks(3);
    const result = await post('/works/publish', { workIds: [...ids, MISSING_ID] });
    expect(result).toEqual({ matched: 3, changed: 3, missing: [MISSING_ID], nextCursor: null });
    expect(await published(ids)).toBe(3);
    expect(await post('/works/publish', { workIds: ids })).toEqual({
      matched: 3,
      changed: 0,
      missing: [],
      nextCursor: null,
    });

    // The bulk write gave the work a new version: an edit from the old ETag is stale.
    const [first] = ids;
    const path = `/works/${first ?? ''}`;
    const read = await api.as(USERS.viewer).request('GET', path);
    expect(read.headers.get('etag')).toBe('"2"');
    await expectResponse(
      await editor().request('PATCH', path, {
        headers: { 'if-match': '"1"' },
        body: { published: false },
      }),
      'PATCH',
      path,
      412,
    );

    expect(await post('/works/unpublish', { workIds: ids })).toMatchObject({ changed: 3 });
    expect(await published(ids)).toBe(0);
  });

  it('resumes after the cursor', async () => {
    const ids = await seedWorks(4);
    const cursor = encodeCursor(ids[1] ?? '');
    expect(await post('/works/publish', { workIds: ids, cursor })).toMatchObject({
      matched: 2,
      changed: 2,
    });
    expect(await published(ids.slice(0, 2))).toBe(0);
    expect(await published(ids.slice(2))).toBe(2);
  });

  it("publishes a batch's 1,200 works in one request, one event each", async () => {
    const ids = await seedWorks(1_200);
    const batchId = await batchOf(ids);
    const [{ last } = { last: 0 }] = rowsOf<{ last: number }>(
      await api.db.execute(sql`select coalesce(max(id), 0)::int as last from outbox`),
    );
    expect(await post('/works/publish', { batchId })).toEqual({
      matched: 1_200,
      changed: 1_200,
      missing: [],
      nextCursor: null,
    });
    expect(await published(ids)).toBe(1_200);
    const events = await api.db.select().from(outbox).where(gt(outbox.id, last));
    expect(events).toHaveLength(1_200);
    expect(new Set(events.map((e) => e.aggregateId)).size).toBe(1_200);
  }, 60_000);
});

describe('POST /collections/{id}/add-works and /remove-works', () => {
  async function collection(slug: string) {
    return expectResponse<{ id: string; version: number }>(
      await editor().request('POST', '/collections', {
        body: { slug, title: slug, visibility: 'public', published: true },
      }),
      'POST',
      '/collections',
      201,
    );
  }

  async function members(id: string): Promise<string[]> {
    const path = `/works?f.collection=${id}&limit=100`;
    const page = await expectResponse<{ items: { id: string }[] }>(
      await api.as(USERS.viewer).request('GET', path),
      'GET',
      path,
      200,
    );
    return page.items.map((item) => item.id);
  }

  it('adds and removes named works and a batch’s works', async () => {
    const c = await collection('bulk-api');
    const add = `/collections/${c.id}/add-works`;
    const remove = `/collections/${c.id}/remove-works`;
    const named = await seedWorks(2);
    await post(add, { workIds: named }, 403, USERS.viewer);
    expect(await post(add, { workIds: [...named, MISSING_ID] })).toEqual({
      matched: 2,
      changed: 2,
      missing: [MISSING_ID],
      nextCursor: null,
    });
    const batched = await seedWorks(3);
    const batchId = await batchOf([...batched, named[0] ?? '']);
    expect(await post(add, { batchId })).toMatchObject({ matched: 4, changed: 3 });
    expect((await members(c.id)).sort()).toEqual([...named, ...batched].sort());
    expect(await post(add, { batchId })).toMatchObject({ matched: 4, changed: 0 });

    expect(await post(remove, { batchId })).toMatchObject({ matched: 4, changed: 4 });
    expect(await members(c.id)).toEqual([named[1]]);
    expect(await post(remove, { workIds: named })).toMatchObject({ matched: 2, changed: 1 });
    expect(await members(c.id)).toEqual([]);

    await post(`/collections/${MISSING_ID}/add-works`, { workIds: named }, 404);
    await post(remove, { batchId: MISSING_ID }, 404);
  });
});
