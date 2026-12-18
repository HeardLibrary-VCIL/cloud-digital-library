import collections from './fixtures/collections.json' with { type: 'json' };
import manifestAv from './fixtures/manifest-av.json' with { type: 'json' };
import manifestBook from './fixtures/manifest-book.json' with { type: 'json' };
import manifestImage from './fixtures/manifest-image.json' with { type: 'json' };
import searchOz from './fixtures/search-oz.json' with { type: 'json' };
import search from './fixtures/search.json' with { type: 'json' };
import workAv from './fixtures/work-av.json' with { type: 'json' };
import workBook from './fixtures/work-book.json' with { type: 'json' };
import workImage from './fixtures/work-image.json' with { type: 'json' };
import type { SiteConfig } from '../src/config/config.js';

/**
 * A stand-in for the Public API on answers recorded from Cdl-demo (`test/fixtures/`, refreshed
 * with `npm run fixtures:record`; the video and audio work comes from the Public API's manifest
 * snapshot). Routes answer from the fixtures; `on()` overrides one route
 * for a test (a 503, a 404, a slow answer).
 */

export const API_BASE = 'https://api.example.org/api/v1';

export const CONFIG: SiteConfig = {
  apiBaseUrl: API_BASE,
  iiifImageBaseUrl: 'https://api.example.org/iiif/3',
};

export const FIXTURES = {
  search,
  searchOz,
  collections,
  workBook,
  workImage,
  workAv,
  manifestBook,
  manifestImage,
  manifestAv,
};

export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

/** An RFC 9457 problem answer, as the Public API sends them. */
export function problem(status: number, kind: string, title: string, headers = {}): Response {
  return new Response(JSON.stringify({ type: `urn:cdl:problem:${kind}`, title, status }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...headers },
  });
}

export const notFound = () => problem(404, 'not-found', 'Not found');
/** The database resuming from auto-pause. */
export const resuming = () =>
  problem(503, 'database-resuming', 'The database is resuming; retry shortly', {
    'retry-after': '15',
  });

const EMPTY_FACETS = { subject: [], name: [], genre: [], language: [], collection: [], year: [] };

type Params = Readonly<Record<string, string>>;
type Handler = (url: URL, params: Params) => Response | Promise<Response>;

/** `/works/:id` against `/works/0199…` → `{ id: '0199…' }`, or undefined. */
function match(pattern: string, path: string): Params | undefined {
  const want = pattern.split('/');
  const have = path.split('/');
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, part] of want.entries()) {
    const value = have[index] ?? '';
    if (part.startsWith(':')) params[part.slice(1)] = decodeURIComponent(value);
    else if (part !== value) return undefined;
  }
  return params;
}

const byId = <T extends { id: string }>(items: readonly T[], id: string | undefined) =>
  items.find((item) => item.id === id);

/**
 * What `GET /suggest` answers in tests (S4): for text starting "rab" or "lit", a subject, the
 * fixture book (one work: it opens), a title several works share, and a collection; nothing
 * otherwise.
 */
export const SUGGESTIONS = [
  {
    kind: 'subject',
    label: 'Rabbits--Juvenile fiction',
    value: 'Rabbits--Juvenile fiction',
    works: 3,
    workId: null,
  },
  {
    kind: 'title',
    label: workBook.title,
    value: workBook.title,
    works: 1,
    workId: workBook.id,
  },
  { kind: 'title', label: 'Rabbit tales', value: 'Rabbit tales', works: 2, workId: null },
  {
    kind: 'collection',
    label: collections.items[0]?.title ?? '',
    value: collections.items[0]?.id ?? '',
    works: 12,
    workId: null,
  },
] as const;

const DEFAULT_ROUTES: readonly (readonly [string, Handler])[] = [
  [
    '/suggest',
    (url) => {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      return json({ items: /^(rab|lit)/.test(q) ? SUGGESTIONS : [] });
    },
  ],
  [
    '/search',
    (url) => {
      const q = url.searchParams.get('q');
      // `facets=false`: the total only, as the API answers it.
      const counted = <T extends { facets: unknown }>(body: T) =>
        url.searchParams.get('facets') === 'false' ? { ...body, facets: EMPTY_FACETS } : body;
      if (q === null) return json(counted(search));
      if (q.toLowerCase() === 'oz') return json(counted(searchOz));
      return json({
        total: 0,
        sort: 'relevance',
        items: [],
        facets: EMPTY_FACETS,
        nextCursor: null,
      });
    },
  ],
  ['/collections', () => json(collections)],
  [
    '/collections/:id',
    (_url, { id }) => {
      const found = byId(collections.items, id);
      return found !== undefined ? json(found) : notFound();
    },
  ],
  [
    '/works/:id',
    (_url, { id }) => {
      const found = byId([workBook, workImage, workAv], id);
      return found !== undefined ? json(found) : notFound();
    },
  ],
  [
    '/iiif/manifests/:id',
    (_url, { id }) => {
      const found = [manifestBook, manifestImage, manifestAv].find((m) =>
        m.id.endsWith(`/${id ?? ''}`),
      );
      return found !== undefined ? json(found) : notFound();
    },
  ],
];

export class FakePublicApi {
  /** Every request, in order. */
  readonly requests: URL[] = [];
  private readonly overrides: (readonly [string, Handler])[] = [];

  /** Answers `pattern` (e.g. `/works/:id`) with `handler` instead of the fixtures. */
  on(pattern: string, handler: Handler): this {
    this.overrides.unshift([pattern, handler]);
    return this;
  }

  /** The requests to `path` (without the API base). */
  calls(path: string): URL[] {
    return this.requests.filter((url) => url.pathname === new URL(`${API_BASE}${path}`).pathname);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.requests.push(url);
    const base = new URL(API_BASE);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return notFound();
    const path = url.pathname.slice(base.pathname.length);
    for (const [pattern, handler] of [...this.overrides, ...DEFAULT_ROUTES]) {
      const params = match(pattern, path);
      if (params !== undefined) return handler(url, params);
    }
    return notFound();
  }
}
