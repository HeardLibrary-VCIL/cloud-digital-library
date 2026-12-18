import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { rowsOf } from '@cdl/db';
import { sql } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  openAdminApiSession,
  type AdminApiSession,
  type CallOptions,
  type Who,
} from './support/admin-api.js';
import { awsClientConfig, stageUnderTest } from './support/stage.js';

/**
 * Slice S4 against a deployed stage: the HTTP API's Cognito JWT authorizer (401), the handler's
 * group checks (403), the work and collection write paths (200/201/204), optimistic concurrency
 * (428, 412) and the same-transaction document rebuild and outbox, all through real tokens.
 *
 * Throwaway users exist only in this stage's pool for the run (AdminCreateUser, deleted in
 * afterAll); works, collections and their outbox rows are run-scoped and deleted too.
 */

const stage = stageUnderTest();
const run = `it${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;

let session: AdminApiSession;
const createdIds: string[] = [];

const call = (who: Who | null, method: string, path: string, options?: CallOptions) =>
  session.call(who, method, path, options);
const usernameOf = (who: Who) => session.usernameOf(who);

const RECORD = {
  titleInfo: [{ title: `Integration test work ${run}` }],
  originInfo: { dateCreated: '1923-04' },
  subject: [{ kind: 'topic', value: 'Integration testing' }],
};

beforeAll(async () => {
  session = await openAdminApiSession(stage, run);
  // Wake the writer (it may be auto-paused) so the tests below measure behaviour, not resume.
  await session.db.execute(sql`select 1`);
}, 180_000);

afterAll(async () => {
  for (const id of createdIds.reverse()) {
    for (const kind of ['works', 'collections']) {
      const current = await call('admin', 'GET', `/${kind}/${id}`);
      if (current.status !== 200) continue;
      await call('admin', 'DELETE', `/${kind}/${id}`, {
        ifMatch: current.headers.get('etag') ?? '',
      });
    }
  }
  if (createdIds.length > 0) {
    const ids = sql.join(
      createdIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await session.db.execute(sql`delete from outbox where aggregate_id in (${ids})`);
  }
  await session.close();
}, 180_000);

describe('authentication at the HTTP API (JWT authorizer)', () => {
  it('answers 401 without a token or with a forged one, before the Lambda runs', async () => {
    const none = await call(null, 'GET', '/me', { token: null });
    expect(none.status).toBe(401);
    const forged = await call(null, 'GET', '/works', {
      token: `${session.tokens.admin.access.slice(0, -10)}AAAAAAAAAA`,
    });
    expect(forged.status).toBe(401);
    expect(forged.headers.get('content-type')).not.toContain('problem');
  });

  it('answers 404 for paths that are not Admin API operations', async () => {
    expect((await call('admin', 'GET', '/nope')).status).toBe(404);
    expect((await call('admin', 'POST', '/me')).status).toBe(404);
  });

  it('refuses ID tokens in the handler (401 problem)', async () => {
    const response = await call(null, 'GET', '/me', { token: session.tokens.admin.id });
    expect(response.status).toBe(401);
    expect(response.json()).toMatchObject({ type: 'urn:cdl:problem:unauthorized' });
  });

  it('refuses a direct invocation without verified claims (defence in depth)', async () => {
    const lambda = new LambdaClient(awsClientConfig);
    const event = {
      version: '2.0',
      routeKey: 'GET /api/admin/v1/me',
      rawPath: '/api/admin/v1/me',
      rawQueryString: '',
      headers: { host: 'direct.invalid' },
      requestContext: {
        http: {
          method: 'GET',
          path: '/api/admin/v1/me',
          protocol: 'HTTP/1.1',
          sourceIp: '0.0.0.0',
        },
        requestId: randomUUID(),
        routeKey: 'GET /api/admin/v1/me',
        stage: '$default',
      },
      isBase64Encoded: false,
    };
    const result = await lambda.send(
      new InvokeCommand({ FunctionName: session.functionName, Payload: JSON.stringify(event) }),
    );
    expect(result.FunctionError).toBeUndefined();
    const payload = JSON.parse(new TextDecoder().decode(result.Payload)) as { statusCode: number };
    expect(payload.statusCode).toBe(401);
  });
});

describe('authorization in the handler (Cognito groups)', () => {
  it.for([
    ['admin', 'admin'],
    ['editor', 'editor'],
    ['viewer', 'viewer'],
    ['none', null],
  ] as const)('GET /me knows the %s user', async ([who, role], { skip }) => {
    // Existing staff (demo, share) have no user outside the groups.
    if (!session.hasRole(who)) skip();
    const response = await call(who, 'GET', '/me');
    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({ username: usernameOf(who), role });
  });

  it('answers 403 below the minimum role of each operation', async () => {
    if (session.hasRole('none')) {
      expect((await call('none', 'GET', '/works')).status).toBe(403);
    }
    expect(
      (
        await call('viewer', 'POST', '/works', {
          body: { accessionNumber: `${run}-x`, mods: RECORD },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call('editor', 'DELETE', `/works/${randomUUID()}`, { ifMatch: '"1"' })).status,
    ).toBe(403);
    expect((await call('viewer', 'GET', '/profile')).status).toBe(200);
    expect((await call('viewer', 'GET', '/coded-terms/marc_relator')).status).toBe(200);
  });
});

describe('works over the deployed stack', () => {
  it('creates, reads, updates with If-Match (412 when stale), lists revisions and deletes', async () => {
    const created = await call('editor', 'POST', '/works', {
      body: { accessionNumber: `${run}-work`, mods: RECORD },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.headers.get('etag')).toBe('"1"');
    const work = created.json() as { id: string; createdBy: string; yearStart: number };
    createdIds.push(work.id);
    expect(work).toMatchObject({ createdBy: usernameOf('editor'), yearStart: 1923 });
    expect(created.headers.get('location')).toBe(`/api/admin/v1/works/${work.id}`);

    const read = await call('viewer', 'GET', `/works/${work.id}`);
    expect(read.status).toBe(200);
    expect(read.json()).toEqual(created.json());

    const path = `/works/${work.id}`;
    expect((await call('editor', 'PATCH', path, { body: { visibility: 'public' } })).status).toBe(
      428,
    );
    const updated = await call('editor', 'PATCH', path, {
      body: { visibility: 'public' },
      ifMatch: '"1"',
    });
    expect(updated.status, updated.text).toBe(200);
    expect(updated.headers.get('etag')).toBe('"2"');

    const stale = await call('admin', 'PATCH', path, {
      body: { visibility: 'private' },
      ifMatch: '"1"',
    });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"2"');
    expect(stale.json()).toMatchObject({ type: 'urn:cdl:problem:precondition-failed' });

    const revisions = await call('viewer', 'GET', `${path}/revisions`);
    expect(revisions.status).toBe(200);
    expect(
      (revisions.json() as { items: { version: number }[] }).items.map((r) => r.version),
    ).toEqual([2, 1]);

    const invalid = await call('editor', 'POST', '/works', {
      body: { accessionNumber: `${run}-bad`, mods: { titleInfo: [] } },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('content-type')).toBe('application/problem+json');
    const duplicate = await call('editor', 'POST', '/works', {
      body: { accessionNumber: `${run}-work`, mods: RECORD },
    });
    expect(duplicate.status).toBe(409);

    // The write transaction rebuilt the document and appended the outbox events.
    const doc = rowsOf<{ title: string; facet_subjects: string[] | string }>(
      await session.db.execute(
        sql`select doc->>'title' as title, facet_subjects from work_documents where work_id = ${work.id}::uuid`,
      ),
    );
    expect(doc[0]?.title).toBe(RECORD.titleInfo[0]?.title);
    const events = rowsOf<{ change: string; version: number }>(
      await session.db.execute(
        sql`select payload->>'change' as change, aggregate_version as version from outbox where aggregate_id = ${work.id}::uuid order by id`,
      ),
    );
    expect(events).toEqual([
      { change: 'created', version: 1 },
      { change: 'updated', version: 2 },
    ]);

    expect((await call('admin', 'DELETE', path, { ifMatch: '"1"' })).status).toBe(412);
    expect((await call('admin', 'DELETE', path, { ifMatch: '"2"' })).status).toBe(204);
    expect((await call('viewer', 'GET', path)).status).toBe(404);
  });
});

describe('collections over the deployed stack', () => {
  it('creates a collection, adds and removes a member, and deletes it', async () => {
    const collection = await call('editor', 'POST', '/collections', {
      body: {
        slug: `${run}-coll`,
        title: `Collection ${run}`,
        published: true,
        visibility: 'public',
      },
    });
    expect(collection.status, collection.text).toBe(201);
    const { id } = collection.json() as { id: string };
    createdIds.push(id);
    const work = await call('editor', 'POST', '/works', {
      body: { accessionNumber: `${run}-member`, mods: RECORD },
    });
    const workId = (work.json() as { id: string }).id;
    createdIds.push(workId);

    const member = `/collections/${id}/works/${workId}`;
    expect((await call('viewer', 'PUT', member)).status).toBe(403);
    expect((await call('editor', 'PUT', member)).status).toBe(201);
    expect((await call('editor', 'PUT', member)).status).toBe(200);
    const facets = rowsOf<{ facet_collections: string[] | string }>(
      await session.db.execute(
        sql`select facet_collections from work_documents where work_id = ${workId}::uuid`,
      ),
    );
    expect(JSON.stringify(facets[0]?.facet_collections)).toContain(id);
    expect((await call('editor', 'DELETE', member)).status).toBe(204);

    const listed = await call('viewer', 'GET', '/collections?limit=100');
    expect(listed.status).toBe(200);

    expect((await call('editor', 'DELETE', `/collections/${id}`, { ifMatch: '"1"' })).status).toBe(
      403,
    );
    expect((await call('admin', 'DELETE', `/collections/${id}`, { ifMatch: '"1"' })).status).toBe(
      204,
    );
  });
});
