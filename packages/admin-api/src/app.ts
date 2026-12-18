import { Logger } from '@aws-lambda-powertools/logger';
import { OpenAPIHono } from '@hono/zod-openapi';
import {
  ConflictError,
  InvalidReferenceError,
  InvalidStateError,
  isDatabaseResuming,
  NotFoundError,
  PreconditionFailedError,
  type Database,
} from '@cdl/db';
import { profileJsonSchema } from '@cdl/domain';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { AdminEnv } from './env.js';
import { etag, PreconditionRequiredError } from './http.js';
import type { IngestPorts } from './ingest.js';
import type { JobPorts } from './jobs.js';
import { ADMIN_BASE_PATH, SECURITY_SCHEME } from './openapi.js';
import { jsonPointer, problem, type ValidationIssue } from './problem.js';
import { registerBatchRoutes } from './routes/batches.js';
import { registerBulkRoutes } from './routes/bulk.js';
import { registerCollectionRoutes } from './routes/collections.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerMetadataJobRoutes } from './routes/metadata-jobs.js';
import { registerReferenceRoutes } from './routes/reference.js';
import { registerWorkRelationRoutes } from './routes/work-relations.js';
import { registerWorkRoutes } from './routes/works.js';

/** Request bodies above this are refused with 413 (a MODS record is a few KB). */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Seconds a client should wait when Aurora is resuming from auto-pause. */
export const RESUME_RETRY_AFTER_SECONDS = 15;

export interface AdminApiOptions {
  /** The database, created on first use (in Lambda, once per execution environment). */
  readonly database: () => Database;
  /**
   * Upload signing, the validator and the workflow (batch routes), created on first use like
   * the database.
   */
  readonly ingest?: () => IngestPorts;
  /** Export and import signing and the metadata-jobs function (ADR 0027), created on first use. */
  readonly jobs?: () => JobPorts;
  /**
   * Called after every successful write (2xx/3xx to a POST, PUT, PATCH or DELETE), once the
   * transaction committed: the outbox relay nudge (S11a, ADR 0039). It never fails the request.
   */
  readonly afterWrite?: () => Promise<void>;
  readonly logger?: Logger;
}

const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Ports used when none are configured: every upload, validation or approval fails (500). */
const UNCONFIGURED_INGEST: IngestPorts = {
  signUpload: () => Promise.reject(new Error('Batch ingest is not configured')),
  requestValidation: () => Promise.reject(new Error('Batch ingest is not configured')),
  startProcessing: () => Promise.reject(new Error('Batch ingest is not configured')),
};

/** Ports used when none are configured: every export or import fails (500). */
const UNCONFIGURED_JOBS: JobPorts = {
  signSheetUpload: () => Promise.reject(new Error('Metadata jobs are not configured')),
  signDownload: () => Promise.reject(new Error('Metadata jobs are not configured')),
  requestJob: () => Promise.reject(new Error('Metadata jobs are not configured')),
};

const VALIDATION_TARGETS = {
  json: 'body',
  param: 'path',
  query: 'query',
  header: 'header',
} as const;

function routes() {
  const api = new OpenAPIHono<AdminEnv>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const location = VALIDATION_TARGETS[result.target as keyof typeof VALIDATION_TARGETS];
      const errors: ValidationIssue[] = result.error.issues.map((issue) => ({
        in: location,
        pointer: jsonPointer(issue.path),
        message: issue.message,
      }));
      return problem(c, 'validation', `The ${location} does not match the schema.`, { errors });
    },
  });
  api.openAPIRegistry.registerComponent('securitySchemes', SECURITY_SCHEME, {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'A Cognito access token of the stage user pool, checked by the HTTP API JWT authorizer.',
  });
  registerReferenceRoutes(api);
  registerCollectionRoutes(api);
  registerWorkRoutes(api);
  registerBatchRoutes(api);
  registerBulkRoutes(api);
  registerWorkRelationRoutes(api);
  registerMetadataJobRoutes(api);
  registerDashboardRoutes(api);
  return api;
}

/** The Admin API document (OpenAPI 3.1), as committed in `openapi/admin.json`. */
export function adminOpenApiDocument(): Record<string, unknown> {
  const doc = routes().getOpenAPI31Document({
    openapi: '3.1.0',
    info: {
      title: 'Cloud Digital Library Admin API',
      version: '1.0.0',
      description:
        'Staff API for works, collections, ingest batches and metadata exports and imports ' +
        '(build plan §6.6). Every ' +
        'operation needs a Cognito access token; `x-cdl-minimum-role` names the lowest group ' +
        '(viewer < editor < admin) allowed. Errors are RFC 9457 problem details. Writes use ' +
        'optimistic concurrency: send the ETag you read as If-Match.',
      license: { name: 'MIT', url: 'https://opensource.org/license/mit' },
    },
    servers: [{ url: ADMIN_BASE_PATH }],
  }) as unknown as {
    paths: Record<string, Record<string, { parameters?: { name: string; required?: boolean }[] }>>;
    components?: { schemas?: Record<string, unknown> };
  };
  // If-Match is optional in the zod schema so that a missing header answers 428, not 400; the
  // document states the contract: it is required.
  for (const operation of Object.values(doc.paths).flatMap((item) => Object.values(item))) {
    for (const parameter of operation.parameters ?? []) {
      if (parameter.name === 'if-match') parameter.required = true;
    }
  }
  // The converter mis-renders exact-optional properties as required: substitute the profile's
  // own JSON Schema, generated by zod itself (the one GET /profile serves). Its `$id` stays, so
  // its internal references keep resolving inside it.
  const profile = profileJsonSchema();
  delete profile['$schema'];
  if (doc.components?.schemas?.['ModsRecord'] === undefined) {
    throw new Error('The ModsRecord component is missing from the document.');
  }
  doc.components.schemas['ModsRecord'] = profile;
  return doc;
}

/**
 * The Admin API (build plan §6.4, §6.6): one Hono app for every `/api/admin/v1` route. Each
 * route checks the caller's group itself (defence in depth behind the JWT authorizer), and
 * maps repository outcomes to RFC 9457 problems.
 */
export function createAdminApi(options: AdminApiOptions): Hono<AdminEnv> {
  const logger = options.logger ?? new Logger({ serviceName: 'admin-api' });
  let database: Database | undefined;
  let ingest: IngestPorts | undefined;
  const resolveIngest = () => (ingest ??= options.ingest?.() ?? UNCONFIGURED_INGEST);
  // Built on first use, so a misconfigured ingest setup fails only the batch routes using it.
  const lazyIngest: IngestPorts = {
    signUpload: (request) => resolveIngest().signUpload(request),
    requestValidation: (request) => resolveIngest().requestValidation(request),
    startProcessing: (request) => resolveIngest().startProcessing(request),
  };
  let jobs: JobPorts | undefined;
  const resolveJobs = () => (jobs ??= options.jobs?.() ?? UNCONFIGURED_JOBS);
  const lazyJobs: JobPorts = {
    signSheetUpload: (request) => resolveJobs().signSheetUpload(request),
    signDownload: (request) => resolveJobs().signDownload(request),
    requestJob: (request) => resolveJobs().requestJob(request),
  };
  const app = new Hono<AdminEnv>();

  app.use('*', async (c, next) => {
    database ??= options.database();
    c.set('db', database);
    c.set('ingest', lazyIngest);
    c.set('jobs', lazyJobs);
    await next();
    if (options.afterWrite !== undefined && WRITE_METHODS.has(c.req.method) && c.res.status < 400) {
      try {
        await options.afterWrite();
      } catch (error) {
        logger.warn('After-write hook failed', { error, path: c.req.path });
      }
    }
  });
  app.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        problem(c, 'payload-too-large', `Bodies are limited to ${MAX_BODY_BYTES} bytes.`),
    }),
  );

  app.route(ADMIN_BASE_PATH, routes());

  app.notFound((c) => problem(c, 'not-found', `No route for ${c.req.method} ${c.req.path}.`));

  app.onError((error, c) => {
    if (error instanceof NotFoundError) return problem(c, 'not-found', error.message);
    if (error instanceof PreconditionFailedError) {
      return problem(c, 'precondition-failed', error.message, {
        headers: { ETag: etag(error.currentVersion) },
      });
    }
    if (error instanceof PreconditionRequiredError) {
      return problem(c, 'precondition-required', error.message);
    }
    if (error instanceof ConflictError) return problem(c, 'conflict', error.message);
    if (error instanceof InvalidStateError) return problem(c, 'invalid-state', error.message);
    if (error instanceof InvalidReferenceError) {
      return problem(c, 'invalid-reference', error.message);
    }
    if (isDatabaseResuming(error) || isDatabaseResuming((error as { cause?: unknown }).cause)) {
      logger.warn('Database still resuming after retries', { path: c.req.path });
      return problem(c, 'database-resuming', 'Aurora is resuming from auto-pause.', {
        headers: { 'Retry-After': String(RESUME_RETRY_AFTER_SECONDS) },
      });
    }
    if (error instanceof HTTPException) {
      return error.status === 400 ? problem(c, 'bad-request', error.message) : error.getResponse();
    }
    logger.error('Unhandled error', {
      error,
      path: c.req.path,
      requestId: c.env.event?.requestContext?.requestId,
    });
    return problem(c, 'internal', 'An unexpected error occurred; it has been logged.');
  });

  return app;
}
