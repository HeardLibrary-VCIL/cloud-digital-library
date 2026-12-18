import type { z, OpenAPIHono } from '@hono/zod-openapi';
import {
  createExport,
  createImport,
  failExport,
  failImport,
  getExport,
  getImport,
  listExports,
  listImportRows,
  listImports,
  NotFoundError,
  startImport,
  type MetadataExport,
  type MetadataImport as ImportRecord,
  type MetadataImportRow,
} from '@cdl/db';
import {
  exportFileName,
  IMPORT_UPLOAD_URL_TTL_SECONDS,
  importSheetKey,
} from '@cdl/metadata-jobs/layout';
import type { AdminEnv } from '../env.js';
import { decodeIdCursor, decodeVersionCursor, encodeCursor, etag } from '../http.js';
import { ADMIN_BASE_PATH, adminRoute, problemResponses } from '../openapi.js';
import {
  Export,
  ExportCreate,
  IdParam,
  ImportCreate,
  ImportCreated,
  ImportRow,
  ImportRowsQuery,
  MetadataImport,
  page,
  PageQuery,
} from '../schemas.js';

/**
 * Metadata exports and CSV re-imports (build plan §6.6, slice S9; ADR 0027). Both run in the
 * metadata-jobs function, invoked asynchronously: clients poll the export or import until it
 * ends. Exports are reads (viewer); imports change works (editor).
 */

const ETAG_HEADER = {
  ETag: { description: 'The version', schema: { type: 'string' as const } },
};
const LOCATION_HEADER = {
  Location: { description: 'URL of the job', schema: { type: 'string' as const } },
};

export function toExport(row: MetadataExport, downloadUrl: string | null = null) {
  return {
    id: row.id,
    format: row.format,
    status: row.status,
    selection: {
      ...(row.selection.q !== undefined ? { q: row.selection.q } : {}),
      ...(row.selection.collectionId !== undefined
        ? { collectionId: row.selection.collectionId }
        : {}),
      ...(row.selection.workIds !== undefined ? { workIds: [...row.selection.workIds] } : {}),
    },
    workCount: row.workCount,
    processedCount: row.processedCount,
    fileName: row.status === 'completed' ? exportFileName(row.id, row.format, row.createdAt) : null,
    size: row.resultSize,
    error: row.error,
    downloadUrl,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  } satisfies z.infer<typeof Export>;
}

export function toImport(row: ImportRecord): z.infer<typeof MetadataImport> {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    rowCount: row.rowCount,
    updatedCount: row.updatedCount,
    unchangedCount: row.unchangedCount,
    errorCount: row.errorCount,
    issues: row.issues,
    startedAt: row.startedAt?.toISOString() ?? null,
    startedBy: row.startedBy,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}

function toImportRow(row: MetadataImportRow): z.infer<typeof ImportRow> {
  return {
    row: row.rowNumber,
    status: row.status,
    workId: row.workId,
    accessionNumber: row.accessionNumber,
    expectedVersion: row.expectedVersion,
    newVersion: row.newVersion,
    errors: row.errors,
  };
}

export function registerMetadataJobRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/exports',
      tags: ['Exports'],
      summary: 'List exports, newest first',
      request: { query: PageQuery },
      responses: {
        200: {
          description: 'One page of exports',
          content: { 'application/json': { schema: page(Export, 'ExportPage') } },
        },
        ...problemResponses('validation', 'bad-request'),
      },
    }),
    async (c) => {
      const { cursor, limit } = c.req.valid('query');
      const result = await listExports(c.get('db'), { before: decodeIdCursor(cursor), limit });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map((row) => toExport(row)),
          nextCursor: result.hasMore && last ? encodeCursor(last.id) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'post',
      path: '/exports',
      tags: ['Exports'],
      summary: 'Export works as a CSV sheet or a zip of MODS (asynchronous: poll the export)',
      request: {
        body: { required: true, content: { 'application/json': { schema: ExportCreate } } },
      },
      responses: {
        202: {
          description: 'Queued',
          headers: { ...ETAG_HEADER, ...LOCATION_HEADER },
          content: { 'application/json': { schema: Export } },
        },
        ...problemResponses('validation', 'bad-request', 'payload-too-large'),
      },
    }),
    async (c) => {
      const { format, selection = {} } = c.req.valid('json');
      const db = c.get('db');
      // Stored without absent keys, so the stored selection is exactly what was asked.
      const stored = {
        ...(selection.q !== undefined ? { q: selection.q } : {}),
        ...(selection.collectionId !== undefined ? { collectionId: selection.collectionId } : {}),
        ...(selection.workIds !== undefined ? { workIds: selection.workIds } : {}),
      };
      const created = await createExport(db, { format, selection: stored }, c.get('principal'));
      try {
        await c
          .get('jobs')
          .requestJob({ kind: 'export', id: created.id, version: created.version });
      } catch (error) {
        await failExport(db, created.id, 'the export job could not be started; try again');
        throw error;
      }
      return c.json(toExport(created), 202, {
        ETag: etag(created.version),
        Location: `${ADMIN_BASE_PATH}/exports/${created.id}`,
      });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/exports/{id}',
      tags: ['Exports'],
      summary: 'Read an export; once completed, with a short-lived download URL',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'The export',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Export } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const found = await getExport(c.get('db'), id);
      if (!found) throw new NotFoundError('export', id);
      const url =
        found.status === 'completed' && found.resultKey !== null
          ? await c.get('jobs').signDownload({ key: found.resultKey })
          : null;
      // The URL is signed per request: never let a cache hand it to someone else later.
      c.header('Cache-Control', 'no-store');
      return c.json(toExport(found, url), 200, { ETag: etag(found.version) });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/metadata-imports',
      tags: ['Metadata imports'],
      summary: 'List CSV metadata imports, newest first',
      request: { query: PageQuery },
      responses: {
        200: {
          description: 'One page of imports',
          content: { 'application/json': { schema: page(MetadataImport, 'MetadataImportPage') } },
        },
        ...problemResponses('validation', 'bad-request'),
      },
    }),
    async (c) => {
      const { cursor, limit } = c.req.valid('query');
      const result = await listImports(c.get('db'), { before: decodeIdCursor(cursor), limit });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map(toImport),
          nextCursor: result.hasMore && last ? encodeCursor(last.id) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/metadata-imports',
      tags: ['Metadata imports'],
      summary: 'Create a CSV metadata import and get the presigned URL for its sheet',
      request: {
        body: { required: true, content: { 'application/json': { schema: ImportCreate } } },
      },
      responses: {
        201: {
          description: `Created; PUT the sheet to \`upload.url\` within ${IMPORT_UPLOAD_URL_TTL_SECONDS / 60} minutes, then start it`,
          headers: { ...ETAG_HEADER, ...LOCATION_HEADER },
          content: { 'application/json': { schema: ImportCreated } },
        },
        ...problemResponses('validation', 'bad-request', 'payload-too-large'),
      },
    }),
    async (c) => {
      const { label, sheet } = c.req.valid('json');
      const created = await createImport(c.get('db'), { label: label ?? null }, c.get('principal'));
      const key = importSheetKey(created.id);
      const expiresAt = new Date(Date.now() + IMPORT_UPLOAD_URL_TTL_SECONDS * 1000).toISOString();
      const signed = await c.get('jobs').signSheetUpload({ key, size: sheet.size });
      return c.json(
        {
          import: toImport(created),
          upload: { key, method: 'PUT' as const, ...signed },
          expiresAt,
        },
        201,
        {
          ETag: etag(created.version),
          Location: `${ADMIN_BASE_PATH}/metadata-imports/${created.id}`,
        },
      );
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/metadata-imports/{id}/start',
      tags: ['Metadata imports'],
      summary: 'Validate the uploaded sheet and, if every row is valid, apply it (asynchronous)',
      request: { params: IdParam },
      responses: {
        202: {
          description: 'Started; the import is `validating`, then `applying`, until it ends',
          headers: { ...ETAG_HEADER, ...LOCATION_HEADER },
          content: { 'application/json': { schema: MetadataImport } },
        },
        ...problemResponses('validation', 'not-found', 'invalid-state'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const db = c.get('db');
      const started = await startImport(db, id, c.get('principal'));
      try {
        await c.get('jobs').requestJob({ kind: 'import', id, version: started.version });
      } catch (error) {
        await failImport(db, id, 'the import job could not be started; create a new import');
        throw error;
      }
      return c.json(toImport(started), 202, {
        ETag: etag(started.version),
        Location: `${ADMIN_BASE_PATH}/metadata-imports/${id}`,
      });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/metadata-imports/{id}',
      tags: ['Metadata imports'],
      summary: 'Read an import: status, counts and sheet-level issues',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'The import',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: MetadataImport } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const found = await getImport(c.get('db'), id);
      if (!found) throw new NotFoundError('import', id);
      return c.json(toImport(found), 200, { ETag: etag(found.version) });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/metadata-imports/{id}/rows',
      tags: ['Metadata imports'],
      summary: 'The rows of an import in sheet order, with their errors',
      request: { params: IdParam, query: ImportRowsQuery },
      responses: {
        200: {
          description: 'One page of rows',
          content: { 'application/json': { schema: page(ImportRow, 'ImportRowPage') } },
        },
        ...problemResponses('validation', 'bad-request', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const { cursor, limit, status } = c.req.valid('query');
      const result = await listImportRows(c.get('db'), id, {
        after: decodeVersionCursor(cursor),
        status,
        limit,
      });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map(toImportRow),
          nextCursor: result.hasMore && last ? encodeCursor(last.rowNumber) : null,
        },
        200,
      );
    },
  );
}
