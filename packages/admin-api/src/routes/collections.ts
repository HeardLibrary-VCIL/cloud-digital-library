import type { z, OpenAPIHono } from '@hono/zod-openapi';
import {
  addCollectionWork,
  createCollection,
  deleteCollection,
  getCollection,
  listCollections,
  NotFoundError,
  removeCollectionWork,
  updateCollection,
  type Collection as CollectionRow,
  type CollectionSummary as CollectionSummaryRow,
  type CollectionChanges,
} from '@cdl/db';
import type { AdminEnv } from '../env.js';
import { decodeIdCursor, encodeCursor, etag, versionFromIfMatch } from '../http.js';
import { ADMIN_BASE_PATH, adminRoute, problemResponses } from '../openapi.js';
import {
  Collection,
  CollectionCreate,
  CollectionPatch,
  CollectionSummary,
  IdParam,
  IfMatch,
  Membership,
  MembershipParams,
  MembershipPut,
  page,
  PageQuery,
} from '../schemas.js';

const ETAG_HEADER = {
  ETag: { description: 'The version, for If-Match', schema: { type: 'string' as const } },
};

function toCollection(row: CollectionRow): z.infer<typeof Collection> {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    visibility: row.visibility,
    published: row.published,
    featured: row.featured,
    representativeWorkId: row.representativeWorkId,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

function toCollectionSummary(row: CollectionSummaryRow): z.infer<typeof CollectionSummary> {
  return {
    ...toCollection(row),
    workCount: row.workCount,
    thumbnailFileSetIds: row.thumbnailFileSetIds,
  };
}

/** Drops absent keys so `exactOptionalPropertyTypes` holds and absent means "unchanged". */
function changesFrom(input: z.infer<typeof CollectionPatch>): CollectionChanges {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

export function registerCollectionRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/collections',
      tags: ['Collections'],
      summary: 'List collections, oldest first',
      request: { query: PageQuery },
      responses: {
        200: {
          description: 'One page of collections',
          content: { 'application/json': { schema: page(CollectionSummary, 'CollectionPage') } },
        },
        ...problemResponses('validation', 'bad-request'),
      },
    }),
    async (c) => {
      const { cursor, limit } = c.req.valid('query');
      const result = await listCollections(c.get('db'), { after: decodeIdCursor(cursor), limit });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map(toCollectionSummary),
          nextCursor: result.hasMore && last ? encodeCursor(last.id) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/collections',
      tags: ['Collections'],
      summary: 'Create a collection',
      request: {
        body: { required: true, content: { 'application/json': { schema: CollectionCreate } } },
      },
      responses: {
        201: {
          description: 'Created; `Location` is its URL',
          headers: {
            ...ETAG_HEADER,
            Location: { description: 'URL of the new collection', schema: { type: 'string' } },
          },
          content: { 'application/json': { schema: Collection } },
        },
        ...problemResponses(
          'validation',
          'bad-request',
          'conflict',
          'invalid-reference',
          'payload-too-large',
        ),
      },
    }),
    async (c) => {
      const input = c.req.valid('json');
      const collection = await createCollection(
        c.get('db'),
        { ...changesFrom(input), slug: input.slug, title: input.title },
        c.get('principal'),
      );
      return c.json(toCollection(collection), 201, {
        ETag: etag(collection.version),
        Location: `${ADMIN_BASE_PATH}/collections/${collection.id}`,
      });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/collections/{id}',
      tags: ['Collections'],
      summary: 'Read a collection',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'The collection',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Collection } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const collection = await getCollection(c.get('db'), id);
      if (!collection) throw new NotFoundError('collection', id);
      return c.json(toCollection(collection), 200, { ETag: etag(collection.version) });
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'patch',
      path: '/collections/{id}',
      tags: ['Collections'],
      summary: 'Change a collection (optimistic concurrency with If-Match)',
      request: {
        params: IdParam,
        headers: IfMatch,
        body: { required: true, content: { 'application/json': { schema: CollectionPatch } } },
      },
      responses: {
        200: {
          description: 'The new version',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Collection } },
        },
        ...problemResponses(
          'validation',
          'bad-request',
          'not-found',
          'conflict',
          'invalid-reference',
          'precondition-failed',
          'precondition-required',
          'payload-too-large',
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const version = versionFromIfMatch(c.req.valid('header')['if-match']);
      const collection = await updateCollection(
        c.get('db'),
        id,
        version,
        changesFrom(c.req.valid('json')),
        c.get('principal'),
      );
      return c.json(toCollection(collection), 200, { ETag: etag(collection.version) });
    },
  );

  app.openapi(
    adminRoute('admin', {
      method: 'delete',
      path: '/collections/{id}',
      tags: ['Collections'],
      summary: 'Delete a collection (its works stay) (If-Match)',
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
      await deleteCollection(c.get('db'), id, version, c.get('principal'));
      return c.body(null, 204);
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'put',
      path: '/collections/{id}/works/{workId}',
      tags: ['Collections'],
      summary: 'Add a work to a collection, or move it',
      request: {
        params: MembershipParams,
        body: { required: false, content: { 'application/json': { schema: MembershipPut } } },
      },
      responses: {
        200: {
          description: 'Already a member (moved if `position` changed)',
          content: { 'application/json': { schema: Membership } },
        },
        201: {
          description: 'Added',
          content: { 'application/json': { schema: Membership } },
        },
        ...problemResponses('validation', 'bad-request', 'not-found'),
      },
    }),
    async (c) => {
      const { id, workId } = c.req.valid('param');
      const { position } = c.req.valid('json');
      const { membership, created } = await addCollectionWork(
        c.get('db'),
        id,
        workId,
        position,
        c.get('principal'),
      );
      const body = { ...membership, createdAt: membership.createdAt.toISOString() };
      return created ? c.json(body, 201) : c.json(body, 200);
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'delete',
      path: '/collections/{id}/works/{workId}',
      tags: ['Collections'],
      summary: 'Remove a work from a collection',
      request: { params: MembershipParams },
      responses: {
        204: { description: 'Removed' },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id, workId } = c.req.valid('param');
      await removeCollectionWork(c.get('db'), id, workId, c.get('principal'));
      return c.body(null, 204);
    },
  );
}
