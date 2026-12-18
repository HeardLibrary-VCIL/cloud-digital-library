import type { z, OpenAPIHono } from '@hono/zod-openapi';
import {
  approveBatch,
  completeValidation,
  countBatchRows,
  createBatch,
  getBatch,
  listBatches,
  listBatchRows,
  NotFoundError,
  reopenBatchForUploads,
  resolveBatchProcessing,
  startValidation,
  type IngestBatch,
  type IngestRow,
} from '@cdl/db';
import {
  batchFileKey,
  batchSheetKey,
  SHEET_CONTENT_TYPE,
  UPLOAD_URL_TTL_SECONDS,
} from '@cdl/ingest/layout';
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
  Batch,
  BatchApprove,
  BatchCreate,
  BatchDetail,
  BatchRow,
  BatchRowsQuery,
  IdempotencyKey,
  IdParam,
  IfMatch,
  type IngestRowData,
  page,
  PageQuery,
  Uploads,
  UploadsRequest,
} from '../schemas.js';

/**
 * Ingest batches (build plan §6.6, slice S5a; ADR 0023): create a batch, get presigned upload
 * URLs for its sheet and files, validate it asynchronously, read the per-row results, approve
 * it. Validation never creates works; approval starts the IngestBatch workflow, which does
 * (S5b, ADR 0025).
 */

const ETAG_HEADER = {
  ETag: { description: 'The version, for If-Match', schema: { type: 'string' as const } },
};
const LOCATION_HEADER = {
  Location: { description: 'URL of the batch', schema: { type: 'string' as const } },
};

export function toBatch(row: IngestBatch): z.infer<typeof Batch> {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    rowCount: row.rowCount,
    okCount: row.okCount,
    errorCount: row.errorCount,
    issues: row.issues,
    sheetKey: row.sheetKey,
    validatedAt: row.validatedAt?.toISOString() ?? null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    approvedBy: row.approvedBy,
    publishOnCompletion: row.publishOnCompletion,
    collectionId: row.collectionId,
    processing: resolveBatchProcessing(row.processing),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

function toRow(row: IngestRow): z.infer<typeof BatchRow> {
  return {
    row: row.rowNumber,
    status: row.status,
    data: row.data as z.infer<typeof IngestRowData>,
    errors: row.errors,
    workId: row.workId,
    fileSetId: row.fileSetId,
  };
}

const batchUrl = (id: string) => `${ADMIN_BASE_PATH}/batches/${id}`;

export function registerBatchRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/batches',
      tags: ['Batches'],
      summary: 'List ingest batches, newest first',
      request: { query: PageQuery },
      responses: {
        200: {
          description: 'One page of batches',
          content: { 'application/json': { schema: page(Batch, 'BatchPage') } },
        },
        ...problemResponses('validation', 'bad-request'),
      },
    }),
    async (c) => {
      const { cursor, limit } = c.req.valid('query');
      const result = await listBatches(c.get('db'), { before: decodeIdCursor(cursor), limit });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map(toBatch),
          nextCursor: result.hasMore && last ? encodeCursor(last.id) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/batches',
      tags: ['Batches'],
      summary: 'Create an ingest batch (send Idempotency-Key to make retries safe)',
      request: {
        headers: IdempotencyKey,
        body: { required: true, content: { 'application/json': { schema: BatchCreate } } },
      },
      responses: {
        200: {
          description: 'A retry: the batch this Idempotency-Key created before',
          headers: { ...ETAG_HEADER, ...LOCATION_HEADER },
          content: { 'application/json': { schema: Batch } },
        },
        201: {
          description: 'Created',
          headers: { ...ETAG_HEADER, ...LOCATION_HEADER },
          content: { 'application/json': { schema: Batch } },
        },
        ...problemResponses('validation', 'bad-request', 'conflict', 'payload-too-large'),
      },
    }),
    async (c) => {
      const { label } = c.req.valid('json');
      const key = c.req.valid('header')['idempotency-key'];
      const { batch, created } = await createBatch(
        c.get('db'),
        { label: label ?? null, idempotencyKey: key ?? null },
        c.get('principal'),
      );
      const headers = { ETag: etag(batch.version), Location: batchUrl(batch.id) };
      return created ? c.json(toBatch(batch), 201, headers) : c.json(toBatch(batch), 200, headers);
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/batches/{id}',
      tags: ['Batches'],
      summary: 'Read a batch: status, counts per row status and sheet-level issues',
      request: { params: IdParam },
      responses: {
        200: {
          description: 'The batch',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: BatchDetail } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const db = c.get('db');
      const batch = await getBatch(db, id);
      if (!batch) throw new NotFoundError('batch', id);
      const rowCounts = await countBatchRows(db, id);
      return c.json({ ...toBatch(batch), rowCounts }, 200, { ETag: etag(batch.version) });
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/batches/{id}/uploads',
      tags: ['Batches'],
      summary: 'Presigned PUT URLs for the sheet and files (a valid batch must be validated again)',
      request: {
        params: IdParam,
        body: { required: true, content: { 'application/json': { schema: UploadsRequest } } },
      },
      responses: {
        200: {
          description: `URLs valid for ${UPLOAD_URL_TTL_SECONDS / 60} minutes`,
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Uploads } },
        },
        ...problemResponses(
          'validation',
          'bad-request',
          'not-found',
          'invalid-state',
          'payload-too-large',
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const { sheet, files = [] } = c.req.valid('json');
      const ingest = c.get('ingest');
      const expiresAt = new Date(Date.now() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString();
      const sign = async (key: string, contentType: string, size: number) => ({
        key,
        method: 'PUT' as const,
        ...(await ingest.signUpload({ key, contentType, size })),
      });
      // Sign first: if signing fails the batch keeps its state. URLs signed for a batch that
      // turns out to be gone or approved are dropped unseen.
      const sheetUpload =
        sheet !== undefined ? await sign(batchSheetKey(id), SHEET_CONTENT_TYPE, sheet.size) : null;
      const fileUploads = await Promise.all(
        files.map(async (file) => ({
          path: file.path,
          ...(await sign(batchFileKey(id, file.path), file.contentType, file.size)),
        })),
      );
      const batch = await reopenBatchForUploads(c.get('db'), id, c.get('principal'));
      return c.json({ sheet: sheetUpload, files: fileUploads, expiresAt }, 200, {
        ETag: etag(batch.version),
      });
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/batches/{id}/validate',
      tags: ['Batches'],
      summary: 'Validate the uploaded sheet and files (asynchronous: poll the batch)',
      request: { params: IdParam },
      responses: {
        202: {
          description: 'Validation started; the batch is `validating` until it ends',
          headers: { ...ETAG_HEADER, ...LOCATION_HEADER },
          content: { 'application/json': { schema: Batch } },
        },
        ...problemResponses('validation', 'not-found', 'invalid-state'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const db = c.get('db');
      const batch = await startValidation(db, id, c.get('principal'));
      try {
        await c.get('ingest').requestValidation({ batchId: batch.id, version: batch.version });
      } catch (error) {
        // Without a run the batch would stay `validating` until it goes stale: end the run now
        // so the user can simply try again.
        await completeValidation(db, batch.id, batch.version, {
          issues: [
            {
              code: 'validator-error',
              message: 'the validator could not be started; validate the batch again',
            },
          ],
          rows: [],
          sheetKey: null,
        });
        throw error;
      }
      return c.json(toBatch(batch), 202, {
        ETag: etag(batch.version),
        Location: batchUrl(batch.id),
      });
    },
  );

  app.openapi(
    adminRoute('editor', {
      method: 'post',
      path: '/batches/{id}/approve',
      tags: ['Batches'],
      summary:
        'Approve a valid batch and start processing it (If-Match; again at its new version: a no-op)',
      description:
        'The optional body sets what happens to each work once its last file set is processed: ' +
        'published, added to a collection (ADR 0044); and how its files are processed: ' +
        '`processing.transcribe`.',
      request: {
        params: IdParam,
        headers: IfMatch,
        body: { required: false, content: { 'application/json': { schema: BatchApprove } } },
      },
      responses: {
        200: {
          description: 'The approved batch',
          headers: ETAG_HEADER,
          content: { 'application/json': { schema: Batch } },
        },
        ...problemResponses(
          'validation',
          'not-found',
          'conflict',
          'invalid-state',
          'invalid-reference',
          'precondition-failed',
          'precondition-required',
        ),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const version = versionFromIfMatch(c.req.valid('header')['if-match']);
      const { publishOnCompletion, collectionId, processing } = c.req.valid('json');
      const { batch } = await approveBatch(c.get('db'), id, version, c.get('principal'), {
        ...(publishOnCompletion !== undefined ? { publishOnCompletion } : {}),
        ...(collectionId !== undefined ? { collectionId } : {}),
        ...(processing !== undefined
          ? {
              processing:
                processing.transcribe !== undefined ? { transcribe: processing.transcribe } : {},
            }
          : {}),
      });
      // Until the workflow's first step runs, the batch stays `approved`: approving again (a
      // no-op at this version) starts the same, idempotently named execution, which also
      // recovers from a failed start (ADR 0025).
      if (batch.status === 'approved') {
        await c.get('ingest').startProcessing({ batchId: batch.id, version: batch.version });
      }
      return c.json(toBatch(batch), 200, { ETag: etag(batch.version) });
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/batches/{id}/rows',
      tags: ['Batches'],
      summary: 'The validated rows of a batch in sheet order, with their errors',
      request: { params: IdParam, query: BatchRowsQuery },
      responses: {
        200: {
          description: 'One page of rows',
          content: { 'application/json': { schema: page(BatchRow, 'BatchRowPage') } },
        },
        ...problemResponses('validation', 'bad-request', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const { cursor, limit, status } = c.req.valid('query');
      const result = await listBatchRows(c.get('db'), id, {
        // Row numbers are positive integers, like versions.
        after: decodeVersionCursor(cursor),
        status,
        limit,
      });
      const last = result.items.at(-1);
      return c.json(
        {
          items: result.items.map(toRow),
          nextCursor: result.hasMore && last ? encodeCursor(last.rowNumber) : null,
        },
        200,
      );
    },
  );
}
