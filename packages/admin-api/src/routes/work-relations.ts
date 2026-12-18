import type { z, OpenAPIHono } from '@hono/zod-openapi';
import {
  getWorkPageText,
  listWorkCollections,
  listWorkDeliveries,
  listWorkFileSetPages,
  listWorkFileSets,
  NotFoundError,
  reorderFileSets,
  type FileSet as FileSetRow,
  type FileSetDerivative,
} from '@cdl/db';
import type { AdminEnv } from '../env.js';
import { decodeVersionCursor, encodeCursor, etag, versionFromIfMatch } from '../http.js';
import { adminRoute, problemResponses } from '../openapi.js';
import type { FileSet } from '../schemas.js';
import {
  FileSetList,
  FileSetOrder,
  FileSetPage,
  FileSetPagesQuery,
  FileSetPageText,
  IdParam,
  IfMatch,
  page,
  WorkCollectionList,
  WorkFileSetPageParams,
  WorkFileSetParams,
} from '../schemas.js';

/** A media-bucket key as the same-origin path CloudFront serves it at (`/media/*`). */
const mediaPath = (key: string) => `/${key}`;

/** What the stage serves of one file set, from its finished derivatives. */
function deliveryOf(
  derivatives: readonly FileSetDerivative[],
): z.infer<typeof FileSet>['delivery'] {
  const hls = derivatives.find((d) => d.kind === 'hls');
  const download = derivatives.find((d) => d.kind === 'download');
  return {
    ...(hls !== undefined ? { hls: mediaPath(hls.key) } : {}),
    captions: derivatives
      .filter((d) => d.kind === 'captions' && d.language !== null)
      .map((d) => ({ language: d.language ?? '', path: mediaPath(d.key) })),
    ...(download !== undefined ? { download: mediaPath(download.key) } : {}),
  };
}

/** The file sets of a work with what the stage serves of each. */
async function fileSetsWithDelivery(
  db: Parameters<typeof listWorkDeliveries>[0],
  workId: string,
  rows: readonly FileSetRow[],
): Promise<z.infer<typeof FileSet>[]> {
  const deliveries = await listWorkDeliveries(db, workId);
  return rows.map((row) =>
    toFileSet(
      row,
      deliveries.filter((d) => d.fileSetId === row.id),
    ),
  );
}

/** The API representation of a file set row (keys and digests stay internal). */
export function toFileSet(
  row: FileSetRow,
  derivatives: readonly FileSetDerivative[] = [],
): z.infer<typeof FileSet> {
  return {
    id: row.id,
    role: row.role,
    rank: row.rank,
    accessionNumber: row.accessionNumber,
    label: row.label,
    mime: row.mime,
    size: row.size,
    width: row.width,
    height: row.height,
    status: row.status,
    hasImage: row.pyramidKey !== null,
    mediaKind: row.mediaKind,
    durationMs: row.durationMs,
    pageCount: row.pageCount,
    media: row.media,
    delivery: deliveryOf(derivatives),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * What the staff UI's work editor needs around a work (slice S8): its file sets (the Structure
 * tab and the viewer), their order, and its collections. The order is part of the work, so
 * changing it is a work write with If-Match on the work's ETag.
 */
export function registerWorkRelationRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works/{id}/file-sets',
      tags: ['Works'],
      summary: "The work's file sets: access (A) before preservation (P), each by rank",
      request: { params: IdParam },
      responses: {
        200: {
          description: 'Every file set of the work',
          content: { 'application/json': { schema: FileSetList } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const db = c.get('db');
      const rows = await listWorkFileSets(db, id);
      return c.json({ items: await fileSetsWithDelivery(db, id, rows) }, 200);
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works/{id}/file-sets/{fileSetId}/pages',
      tags: ['Works'],
      summary: 'The pages of a PDF file set of the work, in order (S16d)',
      request: { params: WorkFileSetParams, query: FileSetPagesQuery },
      responses: {
        200: {
          description: 'One page of pages; each complete page is a IIIF image',
          content: { 'application/json': { schema: page(FileSetPage, 'FileSetPageList') } },
        },
        ...problemResponses('validation', 'bad-request', 'not-found'),
      },
    }),
    async (c) => {
      const { id, fileSetId } = c.req.valid('param');
      const { cursor, limit } = c.req.valid('query');
      // Page numbers are positive integers, like versions.
      const after = decodeVersionCursor(cursor);
      const result = await listWorkFileSetPages(c.get('db'), id, fileSetId, {
        ...(after !== undefined ? { after } : {}),
        limit,
      });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items,
          nextCursor: result.hasMore && last ? encodeCursor(last.seq) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works/{id}/file-sets/{fileSetId}/pages/{seq}/text',
      tags: ['Works'],
      summary: 'The text of one page of a PDF file set of the work (S16e)',
      request: { params: WorkFileSetPageParams },
      responses: {
        200: {
          description: "The page's text and its words, boxes in the page image's pixels",
          content: { 'application/json': { schema: FileSetPageText } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id, fileSetId, seq } = c.req.valid('param');
      const text = await getWorkPageText(c.get('db'), id, fileSetId, seq);
      if (text === undefined) throw new NotFoundError('page text', `${fileSetId}/${seq}`);
      return c.json(
        {
          pageId: text.pageId,
          seq: text.page,
          label: text.label,
          width: text.width,
          height: text.height,
          engine: text.engine,
          text: text.text,
          words: text.words.map((w) => [...w] as [number, number, number, number, string, number]),
          confidence: text.confidence,
          updatedAt: text.updatedAt.toISOString(),
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'put',
      path: '/works/{id}/file-sets/order',
      tags: ['Works'],
      summary: 'Reorder the file sets of one role (a work edit: If-Match with the work ETag)',
      request: {
        params: IdParam,
        headers: IfMatch,
        body: { required: true, content: { 'application/json': { schema: FileSetOrder } } },
      },
      responses: {
        200: {
          description: "The work's file sets in their new order; `ETag` is the work's new version",
          headers: {
            ETag: { description: "The work's new version", schema: { type: 'string' } },
          },
          content: { 'application/json': { schema: FileSetList } },
        },
        ...problemResponses(
          'validation',
          'bad-request',
          'not-found',
          'precondition-failed',
          'precondition-required',
          'invalid-reference',
          'payload-too-large',
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const version = versionFromIfMatch(c.req.valid('header')['if-match']);
      const { role, fileSetIds } = c.req.valid('json');
      const result = await reorderFileSets(
        c.get('db'),
        id,
        version,
        role,
        fileSetIds,
        c.get('principal'),
      );
      const items = await fileSetsWithDelivery(c.get('db'), id, result.fileSets);
      return c.json({ items }, 200, {
        ETag: etag(result.work.version),
      });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/works/{id}/collections',
      tags: ['Works'],
      summary: 'The collections the work belongs to, by title',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'Every collection of the work',
          content: { 'application/json': { schema: WorkCollectionList } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      return c.json({ items: await listWorkCollections(c.get('db'), id) }, 200);
    },
  );
}
