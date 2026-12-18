import {
  addCollectionWork,
  createCollection,
  createDataApiDatabase,
  createWork,
  updateWork,
  type Database,
  type Visibility,
} from '@cdl/db';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S6 against a deployed stage: the Public API through CloudFront (`/api/v1/*`) and on its
 * HTTP API, showing only published, public works and collections, with facets, cursors, cache
 * headers and CORS. Run-scoped works and collections are written through the repositories over
 * the Data API (the real write path) and deleted afterwards.
 */

const stage = stageUnderTest();
const run = `pub${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
/** A word only this run's records contain, so searches see nothing else. */
const token = `zq${randomBytes(4).toString('hex')}`;
const actor = { username: `integration-${run}` };

let edgeBase: string;
let directBase: string;
let db: Database;
/** Set once the database client exists, so cleanup runs only then. */
let connected = false;
const ids: Record<string, string> = {};
const collectionIds: Record<string, string> = {};

function required(outputs: Record<string, string>, key: string): string {
  const value = outputs[key];
  if (value === undefined || value === '') throw new Error(`Missing stack output ${key}`);
  return value;
}

async function addWork(
  key: string,
  title: string,
  options: { visibility?: Visibility; published?: boolean; subject?: string } = {},
): Promise<void> {
  const work = await createWork(
    db,
    {
      accessionNumber: `${run}-${key}`,
      mods: {
        titleInfo: [{ title: `${title} ${token}` }],
        originInfo: { dateCreated: '1923' },
        subject: [{ kind: 'topic', value: options.subject ?? `Subject ${token}` }],
      },
      visibility: options.visibility ?? 'public',
    },
    actor,
  );
  await updateWork(db, work.id, 1, { published: options.published ?? true }, actor);
  ids[key] = work.id;
}

interface Fetched {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

/** GETs a Public API path; retries 503 (Aurora resuming) for up to ~90 s. */
async function get(base: string, path: string, headers: Record<string, string> = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchWithRetry(`${base}${path}`, { headers });
    if (response.status !== 503 || attempt >= 6) {
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: text === '' ? undefined : (JSON.parse(text) as unknown),
      } satisfies Fetched;
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

const viaEdge = (path: string, headers?: Record<string, string>) => get(edgeBase, path, headers);
const direct = (path: string) => get(directBase, path);
/** A query parameter that makes the URL unique, so CloudFront's cache never answers. */
const fresh = () => `nc=${randomBytes(4).toString('hex')}`;

interface Results {
  total: number;
  items: { id: string; accessionNumber: string; collections: { id: string }[] }[];
  facets: Record<string, { value: string; count: number }[]>;
  nextCursor: string | null;
}

beforeAll(async () => {
  const [data, api, edge] = await Promise.all([
    stackOutputs(stage, 'Data'),
    stackOutputs(stage, 'Api'),
    stackOutputs(stage, 'Edge'),
  ]);
  edgeBase = required(edge, 'PublicApiBaseUrl');
  directBase = required(api, 'PublicApiUrl');
  db = createDataApiDatabase(
    {
      resourceArn: required(data, 'ClusterArn'),
      secretArn: required(data, 'SecretArn'),
      database: required(data, 'DatabaseName'),
    },
    { timeoutMs: 100_000, clientConfig: awsClientConfig },
  );
  await db.execute(sql`select 1`);
  connected = true;

  await addWork('first', 'Alpha public view');
  await addWork('second', 'Beta public view', { subject: 'Mountains' });
  await addWork('third', 'Gamma public view', { subject: 'Mountains' });
  await addWork('private', 'Private view', { visibility: 'private' });
  await addWork('institution', 'Institution view', { visibility: 'institution' });
  await addWork('draft', 'Draft view', { published: false });
  const shown = await createCollection(
    db,
    { slug: `${run}-shown`, title: `Shown ${token}`, published: true, visibility: 'public' },
    actor,
  );
  const hidden = await createCollection(
    db,
    { slug: `${run}-hidden`, title: `Hidden ${token}`, published: false, visibility: 'public' },
    actor,
  );
  collectionIds['shown'] = shown.id;
  collectionIds['hidden'] = hidden.id;
  for (const key of ['first', 'private']) {
    await addCollectionWork(db, shown.id, ids[key] ?? '', undefined, actor);
    await addCollectionWork(db, hidden.id, ids[key] ?? '', undefined, actor);
  }
}, 180_000);

afterAll(async () => {
  if (!connected) return;
  await db.execute(sql`delete from works where accession_number like ${`${run}-%`}`);
  await db.execute(sql`delete from collections where slug like ${`${run}-%`}`);
  const all = [...Object.values(ids), ...Object.values(collectionIds)];
  if (all.length > 0) {
    await db.execute(
      sql`delete from outbox where aggregate_id in (${sql.join(
        all.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
  }
}, 180_000);

describe('GET /api/v1/search through CloudFront', () => {
  it('finds only published, public works, with facets, cache headers and CORS', async () => {
    const response = await viaEdge(`/search?q=${token}&${fresh()}`, {
      origin: 'https://example.org',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('strict-transport-security')).toMatch(/max-age=63072000/);
    expect(response.headers.get('server-timing')).toMatch(/^search;dur=/);
    const body = response.body as Results;
    expect(body.total).toBe(3);
    expect(body.items.map((hit) => hit.accessionNumber).sort()).toEqual(
      [`${run}-first`, `${run}-second`, `${run}-third`].sort(),
    );
    expect(body.facets['subject']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 'Mountains', count: 2 }),
        expect.objectContaining({ value: `Subject ${token}`, count: 1 }),
      ]),
    );
    expect(body.facets['collection']).toEqual([
      expect.objectContaining({ value: collectionIds['shown'], count: 1 }),
    ]);
    const first = body.items.find((hit) => hit.id === ids['first']);
    expect(first?.collections.map((c) => c.id)).toEqual([collectionIds['shown']]);
  });

  it('serves a repeated request from the CloudFront cache', async () => {
    const path = `/search?q=${token}&${fresh()}`;
    const first = await viaEdge(path);
    expect(first.headers.get('x-cache')).toMatch(/Miss from cloudfront/i);
    let hit = false;
    for (let attempt = 0; attempt < 5 && !hit; attempt += 1) {
      hit = /Hit from cloudfront/i.test((await viaEdge(path)).headers.get('x-cache') ?? '');
    }
    expect(hit).toBe(true);
  });

  it('filters by facet and collection and pages with cursors', async () => {
    const mountains = (await viaEdge(`/search?q=${token}&f.subject=Mountains&${fresh()}`))
      .body as Results;
    expect(mountains.total).toBe(2);
    const inShown = (await viaEdge(`/search?f.collection=${collectionIds['shown']}&${fresh()}`))
      .body as Results;
    expect(inShown.items.map((hit) => hit.id)).toEqual([ids['first']]);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Results = (
        await viaEdge(`/search?q=${token}&limit=2${cursor ? `&cursor=${cursor}` : ''}`)
      ).body as Results;
      seen.push(...page.items.map((hit) => hit.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen.sort()).toEqual([ids['first'], ids['second'], ids['third']].sort());
  });

  it('answers validation problems (400) for bad parameters', async () => {
    const response = await viaEdge(`/search?f.year=2000-1900&${fresh()}`);
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
  });
});

describe('public reads', () => {
  it('reads a public work and answers 404 for private, institution and unpublished ones', async () => {
    const work = await viaEdge(`/works/${ids['first']}?${fresh()}`);
    expect(work.status).toBe(200);
    expect(work.body).toMatchObject({
      id: ids['first'],
      accessionNumber: `${run}-first`,
      yearStart: 1923,
      collections: [{ id: collectionIds['shown'] }],
    });
    for (const key of ['private', 'institution', 'draft']) {
      const response = await viaEdge(`/works/${ids[key]}?${fresh()}`);
      expect(response.status, key).toBe(404);
      expect(response.body).toMatchObject({ type: 'urn:cdl:problem:not-found' });
    }
  });

  it('lists and reads only published public collections', async () => {
    const shown = await viaEdge(`/collections/${collectionIds['shown']}?${fresh()}`);
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({ slug: `${run}-shown`, workCount: 1 });
    expect((await viaEdge(`/collections/${collectionIds['hidden']}?${fresh()}`)).status).toBe(404);
    const slugs: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (await viaEdge(`/collections?limit=100${cursor ? `&cursor=${cursor}` : ''}`))
        .body as { items: { slug: string }[]; nextCursor: string | null };
      slugs.push(...page.items.map((c) => c.slug));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(slugs).toContain(`${run}-shown`);
    expect(slugs).not.toContain(`${run}-hidden`);
  });

  it('answers /health without caching', async () => {
    const health = await viaEdge('/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });
    expect(health.headers.get('cache-control')).toBe('no-store');
  });
});

describe('the HTTP API behind CloudFront', () => {
  it('serves the same anonymous routes and nothing else', async () => {
    const search = await direct(`/search?q=${token}`);
    expect(search.status).toBe(200);
    expect((search.body as Results).total).toBe(3);
    expect((await direct('/nope')).status).toBe(404);
    const write = await fetchWithRetry(`${directBase}/search`, { method: 'POST' });
    expect(write.status).toBe(404);
  });
});
