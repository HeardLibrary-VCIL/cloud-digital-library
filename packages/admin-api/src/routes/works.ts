import type { z, OpenAPIHono } from '@hono/zod-openapi';
import {
  createWork,
  deleteWork,
  getWork,
  listWorkRevisions,
  listWorks,
  NotFoundError,
  updateWork,
  workFacets,
  type Work as WorkRow,
  type WorkFilters,
  type WorkRevision as WorkRevisionRow,
} from '@cdl/db';
import type { ModsRecord } from '@cdl/domain';
import type { AdminEnv } from '../env.js';
import {
  decodeIdCursor,
  decodeVersionCursor,
  encodeCursor,
  etag,
  versionFromIfMatch,
} from '../http.js';
import { ADMIN_BASE_PATH, adminRoute, problemResponses } from '../openapi.js';
import {
  IdParam,
  IfMatch,
  page,
  PageQuery,
  Work,
  WorkCreate,
  WorkListQuery,
  WorkPatch,
  WorkRevision,
  WorkSummaryPage,
  YEAR_RANGE,
} from '../schemas.js';

const ETAG_HEADER = {
  ETag: { description: 'The version, for If-Match', schema: { type: 'string' as const } },
};

/** The API representation of a work row. */
export function toWork(row: WorkRow): z.infer<typeof Work> {
  return {
    id: row.id,
    accessionNumber: row.accessionNumber,
    workType: row.workType,
    behavior: row.behavior,
    visibility: row.visibility,
    published: row.published,
    profileVersion: row.profileVersion,
    mods: row.mods as ModsRecord,
    representativeFileSetId: row.representativeFileSetId,
    yearStart: row.yearStart,
    yearEnd: row.yearEnd,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

function toRevision(row: WorkRevisionRow): z.infer<typeof WorkRevision> {
  return {
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    snapshot: row.snapshot,
  };
}

/** The list filters of a `GET /works` query, repeated values deduplicated. */
function filtersOf(query: z.infer<typeof WorkListQuery>): WorkFilters {
  const year = query['f.year'];
  const [, from = '0', to] = year === undefined ? [] : (YEAR_RANGE.exec(year) ?? []);
  const collections = query['f.collection'];
  const genres = query['f.genre'];
  return {
    q: query.q,
    ...(collections !== undefined ? { collectionIds: [...new Set(collections)] } : {}),
    ...(genres !== undefined ? { genres: [...new Set(genres)] } : {}),
    visibility: query['f.visibility'],
    ...(query['f.published'] !== undefined ? { published: query['f.published'] === 'true' } : {}),
    ...(year !== undefined ? { year: { from: Number(from), to: Number(to ?? from) } } : {}),
  };
}

export function registerWorkRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works',
      tags: ['Works'],
      summary: 'List works, oldest first; optionally search, filter and count facets',
      request: { query: WorkListQuery },
      responses: {
        200: {
          description: 'One page of works; with `facets=true` also the total and facet counts',
          content: { 'application/json': { schema: WorkSummaryPage } },
        },
        ...problemResponses('validation', 'bad-request'),
      },
    }),
    async (c) => {
      const query = c.req.valid('query');
      const filters = filtersOf(query);
      const db = c.get('db');
      const [result, counts] = await Promise.all([
        listWorks(db, { after: decodeIdCursor(query.cursor), limit: query.limit, ...filters }),
        query.facets === 'true' ? workFacets(db, filters) : undefined,
      ]);
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map((w) => ({ ...w, updatedAt: w.updatedAt.toISOString() })),
          nextCursor: result.hasMore && last ? encodeCursor(last.id) : null,
          ...counts,
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/works',
      tags: ['Works'],
      summary: 'Create a work',
      request: {
        body: { required: true, content: { 'application/json': { schema: WorkCreate } } },
      },
      responses: {
        201: {
          description: 'Created; `Location` is its URL',
          headers: {
            ...ETAG_HEADER,
            Location: { description: 'URL of the new work', schema: { type: 'string' } },
          },
          content: { 'application/json': { schema: Work } },
        },
        ...problemResponses('validation', 'bad-request', 'conflict', 'payload-too-large'),
      },
    }),
    async (c) => {
      const input = c.req.valid('json');
      const work = await createWork(
        c.get('db'),
        {
          accessionNumber: input.accessionNumber,
          mods: input.mods,
          ...(input.workType !== undefined ? { workType: input.workType } : {}),
          ...(input.behavior !== undefined ? { behavior: input.behavior } : {}),
          ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        },
        c.get('principal'),
      );
      return c.json(toWork(work), 201, {
        ETag: etag(work.version),
        Location: `${ADMIN_BASE_PATH}/works/${work.id}`,
      });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works/{id}',
      tags: ['Works'],
      summary: 'Read a work',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'The work',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Work } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const work = await getWork(c.get('db'), id);
      if (!work) throw new NotFoundError('work', id);
      return c.json(toWork(work), 200, { ETag: etag(work.version) });
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'patch',
      path: '/works/{id}',
      tags: ['Works'],
      summary: 'Change a work (optimistic concurrency with If-Match)',
      request: {
        params: IdParam,
        headers: IfMatch,
        body: { required: true, content: { 'application/json': { schema: WorkPatch } } },
      },
      responses: {
        200: {
          description: 'The new version',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Work } },
        },
        ...problemResponses(
          'validation',
          'bad-request',
          'not-found',
          'conflict',
          'precondition-failed',
          'precondition-required',
          'payload-too-large',
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const version = versionFromIfMatch(c.req.valid('header')['if-match']);
      const patch = c.req.valid('json');
      const work = await updateWork(
        c.get('db'),
        id,
        version,
        {
          ...(patch.accessionNumber !== undefined
            ? { accessionNumber: patch.accessionNumber }
            : {}),
          ...(patch.mods !== undefined ? { mods: patch.mods } : {}),
          ...(patch.workType !== undefined ? { workType: patch.workType } : {}),
          ...(patch.behavior !== undefined ? { behavior: patch.behavior } : {}),
          ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
          ...(patch.published !== undefined ? { published: patch.published } : {}),
        },
        c.get('principal'),
      );
      return c.json(toWork(work), 200, { ETag: etag(work.version) });
    },
  );

  app.openapi(
    adminRoute('admin', {
      method: 'delete',
      path: '/works/{id}',
      tags: ['Works'],
      summary: 'Delete a work with its file sets and history (If-Match)',
      request: { params: IdParam, headers: IfMatch },
      responses: {
        204: { description: 'Deleted' },
        ...problemResponses(
          'validation',
          'not-found',
          'precondition-failed',
          'precondition-required',
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const version = versionFromIfMatch(c.req.valid('header')['if-match']);
      await deleteWork(c.get('db'), id, version, c.get('principal'));
      return c.body(null, 204);
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works/{id}/revisions',
      tags: ['Works'],
      summary: 'The record history of a work, newest first',
      request: { params: IdParam, query: PageQuery },
      responses: {
        200: {
          description: 'One page of revisions',
          content: { 'application/json': { schema: page(WorkRevision, 'WorkRevisionPage') } },
        },
        ...problemResponses('validation', 'bad-request', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const { cursor, limit } = c.req.valid('query');
      const result = await listWorkRevisions(c.get('db'), id, {
        before: decodeVersionCursor(cursor),
        limit,
      });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map(toRevision),
          nextCursor: result.hasMore && last ? encodeCursor(last.version) : null,
        },
        200,
      );
    },
  );
}
