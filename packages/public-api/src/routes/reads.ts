import type { OpenAPIHono } from '@hono/zod-openapi';
import {
  getPublicCollection,
  getPublicCollectionBySlug,
  getPublicWork,
  listPublicCollections,
  NotFoundError,
} from '@cdl/db';
import type { PublicEnv } from '../env.js';
import { CACHE_PUBLIC, decodeCursor, encodeCursor, NO_STORE } from '../http.js';
import { CACHE_CONTROL_HEADER, problemResponses, publicRoute } from '../openapi.js';
import {
  CollectionIdParam,
  CollectionsQuery,
  Health,
  IdParam,
  PublicCollection,
  PublicCollectionPage,
  PublicWork,
} from '../schemas.js';

const COLLECTIONS_CURSOR_SCOPE = 'collections';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerReadRoutes(app: OpenAPIHono<PublicEnv>): void {
  app.openapi(
    publicRoute({
      method: 'get',
      path: '/works/{id}',
      tags: ['Works'],
      summary: 'Read a public work',
      description: 'Works that are not published and public answer 404, like missing ones.',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'The work and its MODS record',
          headers: CACHE_CONTROL_HEADER,
          content: { 'application/json': { schema: PublicWork } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const work = await getPublicWork(c.get('db'), id);
      if (!work) throw new NotFoundError('public work', id);
      return c.json(work, 200, { 'Cache-Control': CACHE_PUBLIC });
    },
  );

  app.openapi(
    publicRoute({
      method: 'get',
      path: '/collections',
      tags: ['Collections'],
      summary: 'List published, public collections by title',
      request: { query: CollectionsQuery },
      responses: {
        200: {
          description: 'One page of collections',
          headers: CACHE_CONTROL_HEADER,
          content: { 'application/json': { schema: PublicCollectionPage } },
        },
        ...problemResponses('validation', 'bad-request'),
      },
    }),
    async (c) => {
      const { cursor, limit, featured } = c.req.valid('query');
      // The list without `featured` keeps the scope its cursors had before the filter existed.
      const scope =
        featured === undefined
          ? COLLECTIONS_CURSOR_SCOPE
          : `${COLLECTIONS_CURSOR_SCOPE}:${featured}`;
      const position = decodeCursor(cursor, scope);
      const page = await listPublicCollections(c.get('db'), {
        after: position && { title: position.key, id: position.id },
        ...(featured === undefined ? {} : { featured: featured === 'true' }),
        limit,
      });
      const last = page.items.at(-1);
      return c.json(
        {
          items: page.items,
          nextCursor: page.hasMore && last ? encodeCursor(scope, last.title, last.id) : null,
        },
        200,
        { 'Cache-Control': CACHE_PUBLIC },
      );
    },
  );

  app.openapi(
    publicRoute({
      method: 'get',
      path: '/collections/{id}',
      tags: ['Collections'],
      summary: 'Read a published, public collection, by id or slug',
      description: 'Its works: `GET /search?f.collection={id}` (with the id, not the slug).',
      request: { params: CollectionIdParam },
      responses: {
        200: {
          description: 'The collection',
          headers: CACHE_CONTROL_HEADER,
          content: { 'application/json': { schema: PublicCollection } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const collection = UUID.test(id)
        ? await getPublicCollection(c.get('db'), id)
        : await getPublicCollectionBySlug(c.get('db'), id);
      if (!collection) throw new NotFoundError('public collection', id);
      return c.json(collection, 200, { 'Cache-Control': CACHE_PUBLIC });
    },
  );

  app.openapi(
    publicRoute({
      method: 'get',
      path: '/health',
      tags: ['Health'],
      summary: 'Liveness; never touches the database, so it does not wake Aurora',
      responses: {
        200: {
          description: 'The function is up',
          headers: CACHE_CONTROL_HEADER,
          content: { 'application/json': { schema: Health } },
        },
        ...problemResponses(),
      },
    }),
    (c) => c.json({ status: 'ok' as const }, 200, { 'Cache-Control': NO_STORE }),
  );
}
