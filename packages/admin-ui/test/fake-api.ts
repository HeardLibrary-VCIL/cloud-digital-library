import profile from '@cdl/domain/schema/mods-profile.schema.json' with { type: 'json' };
import type { Dashboard } from '../src/api/dashboard-queries.js';
import type {
  BatchDetail,
  BatchRow,
  Collection,
  CollectionSummary,
  Export,
  FileSet,
  FileSetPage,
  FileSetPageText,
  ImportRow,
  Me,
  MetadataImport,
  Work,
  WorkRevision,
} from '../src/api/client.js';

/**
 * An in-memory Admin API for component tests: the routes the UI calls, with ETags, If-Match
 * (428/412) and problem+json errors shaped like the real API's. Every request is recorded.
 */

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly body: unknown;
}

const NOW = '2026-10-08T12:00:00.000Z';

export function work(overrides: Partial<Work> & { id: string; title?: string }): Work {
  const { title = 'Flatirons from Chautauqua', ...rest } = overrides;
  return {
    accessionNumber: `ACC-${overrides.id.slice(-4)}`,
    workType: 'image',
    behavior: null,
    visibility: 'private',
    published: false,
    profileVersion: '0.1.0',
    mods: { titleInfo: [{ title }] },
    representativeFileSetId: null,
    yearStart: null,
    yearEnd: null,
    version: 1,
    createdAt: NOW,
    createdBy: 'ed',
    updatedAt: NOW,
    updatedBy: 'ed',
    ...rest,
  };
}

export function collection(overrides: Partial<Collection> & { id: string }): Collection {
  return {
    slug: `c-${overrides.id.slice(-4)}`,
    title: 'Chautauqua photographs',
    description: null,
    visibility: 'public',
    published: true,
    featured: false,
    representativeWorkId: null,
    version: 1,
    createdAt: NOW,
    createdBy: 'ed',
    updatedAt: NOW,
    updatedBy: 'ed',
    ...overrides,
  };
}

export function fileSet(overrides: Partial<FileSet> & { id: string }): FileSet {
  return {
    role: 'A',
    rank: 1,
    accessionNumber: `FS-${overrides.id.slice(-4)}`,
    label: null,
    mime: 'image/tiff',
    size: 1024,
    width: 100,
    height: 80,
    status: 'complete',
    hasImage: true,
    mediaKind: 'image',
    durationMs: null,
    pageCount: null,
    media: null,
    delivery: { captions: [] },
    updatedAt: NOW,
    ...overrides,
  };
}

export function batch(overrides: Partial<BatchDetail> & { id: string }): BatchDetail {
  return {
    label: 'Box 1',
    status: 'created',
    rowCount: 0,
    okCount: 0,
    errorCount: 0,
    issues: [],
    sheetKey: null,
    validatedAt: null,
    approvedAt: null,
    approvedBy: null,
    publishOnCompletion: false,
    collectionId: null,
    processing: { transcribe: false },
    version: 1,
    createdAt: NOW,
    createdBy: 'ed',
    updatedAt: NOW,
    updatedBy: 'ed',
    rowCounts: { pending: 0, valid: 0, invalid: 0, processing: 0, completed: 0, failed: 0 },
    ...overrides,
  };
}

export function batchRow(overrides: Partial<BatchRow> & { row: number }): BatchRow {
  return {
    status: 'valid',
    data: {
      cells: {},
      workAccessionNumber: 'COU-1',
      fileAccessionNumber: `COU-1-${String(overrides.row)}`,
      filename: `${String(overrides.row)}.tif`,
      role: 'A',
    },
    errors: [],
    workId: null,
    fileSetId: null,
    ...overrides,
  };
}

export function exportJob(overrides: Partial<Export> & { id: string }): Export {
  return {
    format: 'csv',
    status: 'queued',
    selection: {},
    workCount: 0,
    processedCount: 0,
    fileName: null,
    size: null,
    error: null,
    downloadUrl: null,
    startedAt: null,
    finishedAt: null,
    version: 1,
    createdAt: NOW,
    createdBy: 'ed',
    ...overrides,
  };
}

export function importJob(overrides: Partial<MetadataImport> & { id: string }): MetadataImport {
  return {
    label: 'edits.csv',
    status: 'created',
    rowCount: 0,
    updatedCount: 0,
    unchangedCount: 0,
    errorCount: 0,
    issues: [],
    startedAt: null,
    startedBy: null,
    finishedAt: null,
    version: 1,
    createdAt: NOW,
    createdBy: 'ed',
    ...overrides,
  };
}

export const IDS = {
  w1: '01990000-0000-7000-8000-000000000001',
  w2: '01990000-0000-7000-8000-000000000002',
  c1: '01990000-0000-7000-8000-0000000000c1',
  c2: '01990000-0000-7000-8000-0000000000c2',
  f1: '01990000-0000-7000-8000-0000000000f1',
  f2: '01990000-0000-7000-8000-0000000000f2',
  f3: '01990000-0000-7000-8000-0000000000f3',
  b1: '01990000-0000-7000-8000-0000000000b1',
  e1: '01990000-0000-7000-8000-0000000000e1',
  i1: '01990000-0000-7000-8000-0000000000a1',
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function problem(status: number, kind: string, detail: string, extra: object = {}): Response {
  return new Response(
    JSON.stringify({ type: `urn:cdl:problem:${kind}`, title: kind, status, detail, ...extra }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
}

export class FakeAdminApi {
  me: Me = { sub: 's', username: 'ed', groups: ['editor'], role: 'editor' };
  works = new Map<string, Work>();
  collections = new Map<string, Collection>();
  fileSets = new Map<string, FileSet[]>();
  /** Pages of PDF file sets, by file set id (S16d). */
  pages = new Map<string, FileSetPage[]>();
  /** Page texts, by `<file set id>/<seq>` (S16e). */
  pageTexts = new Map<string, FileSetPageText>();
  /** Revisions per work, newest first; without an entry a work has one (its current version). */
  revisions = new Map<string, WorkRevision[]>();
  memberships = new Map<string, Set<string>>();
  batches = new Map<string, BatchDetail>();
  batchRows = new Map<string, BatchRow[]>();
  exports = new Map<string, Export>();
  imports = new Map<string, MetadataImport>();
  importRows = new Map<string, ImportRow[]>();
  requests: RecordedRequest[] = [];
  /** Next response override for `METHOD /path`, e.g. a forced 412. */
  overrides = new Map<string, () => Response>();

  as(role: Me['role']): this {
    this.me = { ...this.me, role, groups: role === null ? [] : [role] };
    return this;
  }

  addWork(value: Work): Work {
    this.works.set(value.id, value);
    return value;
  }

  addCollection(value: Collection): Collection {
    this.collections.set(value.id, value);
    return value;
  }

  /** A `GET /collections` item: the member count and the members' first image thumbnails. */
  /** `GET /works?facets=true`'s total and counts over `matches`, as the API orders them. */
  workFacets(matches: readonly Work[], genresOf: (w: Work) => string[]) {
    const tally = (keys: (w: Work) => string[], label: (value: string) => string) => {
      const counts = new Map<string, number>();
      for (const w of matches) for (const k of keys(w)) counts.set(k, (counts.get(k) ?? 0) + 1);
      return [...counts]
        .map(([value, count]) => ({ value, label: label(value), count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    };
    const fixed = (values: [string, string, (w: Work) => boolean][]) =>
      values.map(([value, label, test]) => ({ value, label, count: matches.filter(test).length }));
    const decades = tally(
      (w) => {
        if (w.yearStart === null) return [];
        const first = Math.floor(w.yearStart / 10);
        const last = Math.floor((w.yearEnd ?? w.yearStart) / 10);
        return Array.from({ length: last - first + 1 }, (_, i) => {
          const d = (first + i) * 10;
          return `${String(d)}-${String(d + 9)}`;
        });
      },
      (value) => `${value.slice(0, value.indexOf('-', 1))}s`,
    ).sort((a, b) => Number.parseInt(a.value, 10) - Number.parseInt(b.value, 10));
    return {
      total: matches.length,
      facets: {
        visibility: fixed([
          ['public', 'Public', (w) => w.visibility === 'public'],
          ['institution', 'Institution', (w) => w.visibility === 'institution'],
          ['private', 'Private', (w) => w.visibility === 'private'],
        ]),
        published: fixed([
          ['true', 'Published', (w) => w.published],
          ['false', 'Not published', (w) => !w.published],
        ]),
        collection: tally(
          (w) => [...this.memberships].filter(([, ids]) => ids.has(w.id)).map(([id]) => id),
          (id) => this.collections.get(id)?.title ?? id,
        ),
        genre: tally(genresOf, (value) => value),
        year: decades,
      },
    };
  }

  collectionSummary(c: Collection): CollectionSummary {
    const members = [...(this.memberships.get(c.id) ?? [])];
    const thumbnails = [...new Set([c.representativeWorkId, ...members])]
      .map((id) => (this.fileSets.get(id ?? '') ?? []).find((f) => f.role === 'A' && f.hasImage))
      .flatMap((f) => (f ? [f.id] : []));
    return { ...c, workCount: members.length, thumbnailFileSetIds: thumbnails.slice(0, 2) };
  }

  /** `GET /dashboard` computed from the fake's works, collections, file sets and batches. */
  dashboard(): Dashboard {
    const works = [...this.works.values()];
    const collections = [...this.collections.values()];
    const fileSets = [...this.fileSets.values()].flat();
    const newestFirst = <T extends { updatedAt: string }>(items: T[]) =>
      [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5);
    const thumbnail = (work: Work) =>
      (this.fileSets.get(work.id) ?? []).find((f) => f.role === 'A' && f.hasImage)?.id ?? null;
    const toWork = (w: Work) => ({
      id: w.id,
      accessionNumber: w.accessionNumber,
      title: w.mods.titleInfo[0]?.title ?? null,
      visibility: w.visibility,
      published: w.published,
      version: w.version,
      updatedAt: w.updatedAt,
      thumbnailFileSetId: thumbnail(w),
    });
    const toCollection = (c: Collection) => {
      const members = [...(this.memberships.get(c.id) ?? [])];
      const first = members.map((id) => this.works.get(id)).find((w) => w && thumbnail(w));
      return {
        id: c.id,
        slug: c.slug,
        title: c.title,
        published: c.published,
        workCount: members.length,
        updatedAt: c.updatedAt,
        thumbnailFileSetId: first ? thumbnail(first) : null,
      };
    };
    const count = (predicate: (w: Work) => boolean) => works.filter(predicate).length;
    return {
      works: {
        total: works.length,
        published: count((w) => w.published),
        public: count((w) => w.visibility === 'public'),
        institution: count((w) => w.visibility === 'institution'),
        private: count((w) => w.visibility === 'private'),
      },
      collections: {
        total: collections.length,
        published: collections.filter((c) => c.published).length,
      },
      fileSets: { total: fileSets.length, withImage: fileSets.filter((f) => f.hasImage).length },
      attention: {
        batches: newestFirst(
          [...this.batches.values()].filter((b) =>
            ['invalid', 'valid', 'completed_with_errors', 'failed'].includes(b.status),
          ),
        ).map((b) => ({
          id: b.id,
          label: b.label,
          status: b.status,
          rowCount: b.rowCount,
          errorCount: b.errorCount,
          updatedAt: b.updatedAt,
        })),
        unpublishedCollections: newestFirst(collections.filter((c) => !c.published)).map(
          toCollection,
        ),
        unpublishedWorks: newestFirst(works.filter((w) => !w.published)).map(toWork),
      },
      recentWorks: newestFirst(works).map(toWork),
      recentCollections: newestFirst(collections).slice(0, 4).map(toCollection),
    };
  }

  requestsTo(method: string, path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/admin\/v1/, '');
    const text = request.method === 'GET' ? '' : await request.text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    this.requests.push({
      method: request.method,
      path,
      query: url.searchParams,
      headers: request.headers,
      body,
    });
    const override = this.overrides.get(`${request.method} ${path}`);
    if (override !== undefined) {
      this.overrides.delete(`${request.method} ${path}`);
      return override();
    }
    return this.route(request.method, path, url.searchParams, request.headers, body);
  }

  private route(
    method: string,
    path: string,
    query: URLSearchParams,
    headers: Headers,
    body: unknown,
  ): Response {
    const segments = path.split('/').filter(Boolean);
    const ifMatch = headers.get('if-match');
    const guard = (version: number): Response | undefined => {
      if (ifMatch === null) return problem(428, 'precondition-required', 'Send If-Match');
      if (ifMatch !== `"${String(version)}"`) {
        return new Response(
          JSON.stringify({
            type: 'urn:cdl:problem:precondition-failed',
            title: 'stale',
            status: 412,
          }),
          {
            status: 412,
            headers: { 'content-type': 'application/problem+json', etag: `"${String(version)}"` },
          },
        );
      }
      return undefined;
    };

    if (method === 'GET' && path === '/me') return json(200, this.me);
    if (method === 'GET' && path === '/profile') return json(200, profile);
    if (method === 'GET' && path === '/dashboard') return json(200, this.dashboard());
    if (method === 'GET' && segments[0] === 'coded-terms') {
      return json(200, {
        items:
          segments[1] === 'marc_relator'
            ? [
                {
                  id: 'http://id.loc.gov/vocabulary/relators/pht',
                  code: 'pht',
                  label: 'Photographer',
                  description: null,
                  deprecated: false,
                },
                {
                  id: 'http://id.loc.gov/vocabulary/relators/aut',
                  code: 'aut',
                  label: 'Author',
                  description: null,
                  deprecated: false,
                },
              ]
            : [
                {
                  id: 'http://rightsstatements.org/vocab/NoC-US/1.0/',
                  code: 'NoC-US',
                  label: 'No Copyright - United States',
                  description: null,
                  deprecated: false,
                },
              ],
      });
    }

    if (
      method === 'POST' &&
      ((segments[0] === 'works' && (segments[1] === 'publish' || segments[1] === 'unpublish')) ||
        (segments[0] === 'collections' &&
          (segments[2] === 'add-works' || segments[2] === 'remove-works')))
    ) {
      return this.bulk(segments, body as { workIds?: string[]; batchId?: string });
    }

    if (segments[0] === 'works') {
      const id = segments[1];
      if (id === undefined) {
        if (method === 'POST') {
          const input = body as { accessionNumber: string; mods: Work['mods'] };
          if ([...this.works.values()].some((w) => w.accessionNumber === input.accessionNumber)) {
            return problem(409, 'conflict', 'duplicate');
          }
          const created = this.addWork(work({ id: IDS.w2, ...input }));
          return json(201, created, { etag: '"1"' });
        }
        const q = query.get('q')?.toLowerCase();
        const members = query.getAll('f.collection');
        const genres = query.getAll('f.genre');
        const visibility = query.get('f.visibility');
        const published = query.get('f.published');
        const year = query.get('f.year');
        const [, from, to] =
          (year === null ? null : /^(-?\d+)(?:-(-?\d+))?$/.exec(year))?.map(Number) ?? [];
        const genresOf = (w: Work) => (w.mods.genre ?? []).map((g) => g.value);
        const matches = [...this.works.values()]
          .filter((w) => q === undefined || JSON.stringify(w).toLowerCase().includes(q))
          .filter((w) => members.every((id) => this.memberships.get(id)?.has(w.id) ?? false))
          .filter((w) => genres.every((g) => genresOf(w).includes(g)))
          .filter((w) => visibility === null || w.visibility === visibility)
          .filter((w) => published === null || String(w.published) === published)
          .filter(
            (w) =>
              from === undefined ||
              (w.yearStart !== null &&
                w.yearStart <= (to ?? from) &&
                (w.yearEnd ?? w.yearStart) >= from),
          );
        const items = matches.map((w) => ({
          id: w.id,
          accessionNumber: w.accessionNumber,
          title: w.mods.titleInfo[0]?.title ?? null,
          workType: w.workType,
          visibility: w.visibility,
          published: w.published,
          version: w.version,
          updatedAt: w.updatedAt,
        }));
        if (query.get('facets') !== 'true') return json(200, { items, nextCursor: null });
        return json(200, { items, nextCursor: null, ...this.workFacets(matches, genresOf) });
      }
      const current = this.works.get(id);
      if (current === undefined) return problem(404, 'not-found', `work ${id}`);
      const sub = segments.slice(2).join('/');
      if (sub === '' && method === 'GET')
        return json(200, current, { etag: `"${String(current.version)}"` });
      if (sub === '' && method === 'PATCH') {
        const refused = guard(current.version);
        if (refused) return refused;
        const next = { ...current, ...(body as object), version: current.version + 1 };
        this.works.set(id, next);
        return json(200, next, { etag: `"${String(next.version)}"` });
      }
      if (sub === '' && method === 'DELETE') {
        const refused = guard(current.version);
        if (refused) return refused;
        this.works.delete(id);
        return new Response(null, { status: 204 });
      }
      if (sub === 'file-sets' && method === 'GET')
        return json(200, { items: this.fileSets.get(id) ?? [] });
      const textOf = /^file-sets\/([^/]+)\/pages\/(\d+)\/text$/.exec(sub);
      if (textOf !== null && method === 'GET') {
        const [, of = '', seq = ''] = textOf;
        const own = (this.fileSets.get(id) ?? []).some((f) => f.id === of);
        const text = own ? this.pageTexts.get(`${of}/${seq}`) : undefined;
        if (text === undefined) return problem(404, 'not-found', `page text ${of}/${seq}`);
        return json(200, text);
      }
      const pagesOf = /^file-sets\/([^/]+)\/pages$/.exec(sub)?.[1];
      if (pagesOf !== undefined && method === 'GET') {
        const own = (this.fileSets.get(id) ?? []).some((f) => f.id === pagesOf);
        if (!own) return problem(404, 'not-found', `file set ${pagesOf}`);
        return json(200, { items: this.pages.get(pagesOf) ?? [], nextCursor: null });
      }
      if (sub === 'file-sets/order' && method === 'PUT') {
        const refused = guard(current.version);
        if (refused) return refused;
        const { role, fileSetIds } = body as { role: string; fileSetIds: string[] };
        const all = this.fileSets.get(id) ?? [];
        const reordered = [
          ...fileSetIds.flatMap((fid, index) => {
            const found = all.find((f) => f.id === fid);
            return found ? [{ ...found, rank: index + 1 }] : [];
          }),
          ...all.filter((f) => f.role !== role),
        ];
        this.fileSets.set(id, reordered);
        const next = { ...current, version: current.version + 1 };
        this.works.set(id, next);
        return json(200, { items: reordered }, { etag: `"${String(next.version)}"` });
      }
      if (sub === 'collections' && method === 'GET') {
        const items = [...this.memberships.entries()]
          .filter(([, members]) => members.has(id))
          .map(([cid], index) => {
            const c = this.collections.get(cid);
            return { id: cid, slug: c?.slug ?? '', title: c?.title ?? '', position: index + 1 };
          });
        return json(200, { items });
      }
      if (sub === 'revisions' && method === 'GET') {
        return json(200, {
          items: this.revisions.get(id) ?? [
            {
              version: current.version,
              createdAt: NOW,
              createdBy: 'ed',
              snapshot: { mods: current.mods },
            },
          ],
          nextCursor: null,
        });
      }
    }

    if (segments[0] === 'collections') {
      const id = segments[1];
      if (id === undefined) {
        if (method === 'POST') {
          const created = this.addCollection(collection({ id: IDS.c1, ...(body as object) }));
          return json(201, created, { etag: '"1"' });
        }
        return json(200, {
          items: [...this.collections.values()].map((c) => this.collectionSummary(c)),
          nextCursor: null,
        });
      }
      const current = this.collections.get(id);
      if (current === undefined) return problem(404, 'not-found', `collection ${id}`);
      if (segments[2] === 'works' && segments[3] !== undefined) {
        const members = this.memberships.get(id) ?? new Set<string>();
        this.memberships.set(id, members);
        if (method === 'PUT') {
          const created = !members.has(segments[3]);
          members.add(segments[3]);
          return json(created ? 201 : 200, {
            collectionId: id,
            workId: segments[3],
            position: members.size,
            createdAt: NOW,
          });
        }
        members.delete(segments[3]);
        return new Response(null, { status: 204 });
      }
      if (method === 'GET') return json(200, current, { etag: `"${String(current.version)}"` });
      if (method === 'PATCH') {
        const refused = guard(current.version);
        if (refused) return refused;
        const next = { ...current, ...(body as object), version: current.version + 1 };
        this.collections.set(id, next);
        return json(200, next, { etag: `"${String(next.version)}"` });
      }
    }
    const jobs = this.routeJobs(method, segments, query, ifMatch, body);
    if (jobs !== undefined) return jobs;
    return problem(404, 'not-found', `No route for ${method} ${path}`);
  }

  /** The bulk endpoints (ADR 0044), in one request whatever the selection's size. */
  private bulk(segments: string[], body: { workIds?: string[]; batchId?: string }): Response {
    const ids =
      body.workIds ??
      [...new Set((this.batchRows.get(body.batchId ?? '') ?? []).map((r) => r.workId))].filter(
        (id): id is string => id !== null,
      );
    const found = ids.filter((id) => this.works.has(id));
    let changed = 0;
    if (segments[0] === 'works') {
      const published = segments[1] === 'publish';
      for (const id of found) {
        const current = this.works.get(id);
        if (current === undefined || current.published === published) continue;
        this.works.set(id, { ...current, published, version: current.version + 1 });
        changed += 1;
      }
    } else {
      const collectionId = segments[1] ?? '';
      if (!this.collections.has(collectionId)) {
        return problem(404, 'not-found', `collection ${collectionId}`);
      }
      const members = this.memberships.get(collectionId) ?? new Set<string>();
      this.memberships.set(collectionId, members);
      for (const id of found) {
        const adding = segments[2] === 'add-works';
        if (members.has(id) === adding) continue;
        if (adding) members.add(id);
        else members.delete(id);
        changed += 1;
      }
    }
    return json(200, {
      matched: found.length,
      changed,
      missing: ids.filter((id) => !this.works.has(id)),
      nextCursor: null,
    });
  }

  /** Batches, exports and metadata imports (S9); state changes are the tests' to make. */
  private routeJobs(
    method: string,
    segments: string[],
    query: URLSearchParams,
    ifMatch: string | null,
    body: unknown,
  ): Response | undefined {
    const [resource, id, action] = segments;
    const page = (items: unknown[]) => json(200, { items, nextCursor: null });
    if (resource === 'batches') {
      if (id === undefined) {
        if (method === 'POST') {
          const created = batch({ id: IDS.b1, label: (body as { label: string | null }).label });
          this.batches.set(created.id, created);
          return json(201, created, { etag: '"1"' });
        }
        return page([...this.batches.values()]);
      }
      const current = this.batches.get(id);
      if (current === undefined) return problem(404, 'not-found', `batch ${id}`);
      const save = (changes: Partial<BatchDetail>) => {
        const next = { ...current, ...changes, version: current.version + 1 };
        this.batches.set(id, next);
        return next;
      };
      if (method === 'GET' && action === undefined) {
        return json(200, current, { etag: `"${String(current.version)}"` });
      }
      if (method === 'GET' && action === 'rows') {
        const status = query.get('status');
        return page((this.batchRows.get(id) ?? []).filter((r) => !status || r.status === status));
      }
      if (method === 'POST' && action === 'uploads') {
        const request = body as {
          sheet?: { size: number };
          files?: { path: string; contentType: string }[];
        };
        const sign = (key: string, contentType: string) => ({
          key,
          url: `https://ingest.example/${key}?X-Amz-Signature=x`,
          method: 'PUT',
          headers: { 'content-type': contentType },
        });
        const reopened = save({ status: current.status === 'valid' ? 'created' : current.status });
        return json(
          200,
          {
            sheet: request.sheet ? sign(`batches/${id}/sheet.csv`, 'text/csv') : null,
            files: (request.files ?? []).map((f) => ({
              path: f.path,
              ...sign(`batches/${id}/files/${f.path}`, f.contentType),
            })),
            expiresAt: NOW,
          },
          { etag: `"${String(reopened.version)}"` },
        );
      }
      if (method === 'POST' && action === 'validate') {
        return json(202, save({ status: 'validating' }));
      }
      if (method === 'POST' && action === 'approve') {
        if (ifMatch !== `"${String(current.version)}"`) {
          return problem(412, 'precondition-failed', 'stale');
        }
        const options = (body ?? {}) as Partial<
          Pick<BatchDetail, 'publishOnCompletion' | 'collectionId'> & {
            processing: Partial<BatchDetail['processing']>;
          }
        >;
        return json(
          200,
          save({
            status: 'approved',
            approvedAt: NOW,
            approvedBy: this.me.username,
            publishOnCompletion: options.publishOnCompletion ?? false,
            collectionId: options.collectionId ?? null,
            processing: { transcribe: options.processing?.transcribe ?? false },
          }),
        );
      }
    }
    if (resource === 'exports') {
      if (id === undefined) {
        if (method === 'POST') {
          const input = body as Pick<Export, 'format' | 'selection'>;
          const created = exportJob({
            id: IDS.e1,
            format: input.format,
            selection: input.selection,
          });
          this.exports.set(created.id, created);
          return json(202, created, { etag: '"1"' });
        }
        return page([...this.exports.values()]);
      }
      const current = this.exports.get(id);
      if (current === undefined) return problem(404, 'not-found', `export ${id}`);
      return json(200, {
        ...current,
        downloadUrl:
          current.status === 'completed' ? `https://artifacts.example/exports/${id}/f.csv` : null,
      });
    }
    if (resource === 'metadata-imports') {
      if (id === undefined) {
        if (method === 'POST') {
          const input = body as { label: string | null };
          const created = importJob({ id: IDS.i1, label: input.label });
          this.imports.set(created.id, created);
          return json(
            201,
            {
              import: created,
              upload: {
                key: `imports/${created.id}/sheet.csv`,
                url: `https://ingest.example/imports/${created.id}/sheet.csv?X-Amz-Signature=x`,
                method: 'PUT',
                headers: { 'content-type': 'text/csv' },
              },
              expiresAt: NOW,
            },
            { etag: '"1"' },
          );
        }
        return page([...this.imports.values()]);
      }
      const current = this.imports.get(id);
      if (current === undefined) return problem(404, 'not-found', `import ${id}`);
      if (method === 'POST' && action === 'start') {
        const started = { ...current, status: 'validating' as const, version: 2 };
        this.imports.set(id, started);
        return json(202, started);
      }
      if (action === 'rows') {
        const status = query.get('status');
        return page((this.importRows.get(id) ?? []).filter((r) => !status || r.status === status));
      }
      return json(200, current);
    }
    return undefined;
  }
}
