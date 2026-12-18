import { Logger } from '@aws-lambda-powertools/logger';
import { OpenAPIHono } from '@hono/zod-openapi';
import {
  isDatabaseResuming,
  NotFoundError,
  postgresSearch,
  type Database,
  type SearchPort,
} from '@cdl/db';
import { profileJsonSchema } from '@cdl/domain';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { PublicEnv } from './env.js';
import { CACHE_PUBLIC } from './http.js';
import { PUBLIC_BASE_PATH } from './openapi.js';
import { jsonPointer, problem, type ValidationIssue } from './problem.js';
import type { QueryVectors } from './query-vectors.js';
import { registerFacetRoutes } from './routes/facets.js';
import { registerIiifRoutes } from './routes/iiif.js';
import { registerReadRoutes } from './routes/reads.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerSuggestRoutes } from './routes/suggest.js';

/** Seconds a client should wait when Aurora is resuming from auto-pause. */
export const RESUME_RETRY_AFTER_SECONDS = 15;
/** Seconds before a client retries a page whose content matching is unavailable. */
export const SEARCH_RETRY_AFTER_SECONDS = 5;

export interface PublicApiOptions {
  /** The database, created on first use (in Lambda, once per execution environment). */
  readonly database: () => Database;
  /** The search adapter; PostgreSQL full-text search on the same database by default. */
  readonly search?: (db: Database) => SearchPort;
  /** Query vectors for search with image results (S14b); without them, keyword search only. */
  readonly queryVectors?: () => QueryVectors | undefined;
  readonly logger?: Logger;
}

function routes() {
  const api = new OpenAPIHono<PublicEnv>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const location = result.target === 'param' ? 'path' : 'query';
      const errors: ValidationIssue[] = result.error.issues.map((issue) => ({
        in: location,
        pointer: jsonPointer(issue.path),
        message: issue.message,
      }));
      return problem(c, 'validation', `The ${location} does not match the schema.`, {
        errors,
        cacheControl: CACHE_PUBLIC,
      });
    },
  });
  registerSearchRoutes(api);
  registerSuggestRoutes(api);
  registerFacetRoutes(api);
  registerReadRoutes(api);
  registerIiifRoutes(api);
  return api;
}

/** The Public API document (OpenAPI 3.1), as committed in `openapi/public.json`. */
export function publicOpenApiDocument(): Record<string, unknown> {
  const doc = routes().getOpenAPI31Document({
    openapi: '3.1.0',
    info: {
      title: 'Cloud Digital Library Public API',
      version: '1.0.0',
      description:
        'Anonymous, cached read API over published, public works and collections (build plan ' +
        '§6.6): search with facets, suggestions while typing, work and collection reads, IIIF ' +
        'Presentation 3 manifests ' +
        'and collections. Errors are RFC 9457 problem ' +
        'details; lists use opaque cursors. While the database resumes from auto-pause the API ' +
        'answers 503 with Retry-After.',
      license: { name: 'MIT', url: 'https://opensource.org/license/mit' },
    },
    servers: [{ url: PUBLIC_BASE_PATH }],
  }) as unknown as { components?: { schemas?: Record<string, unknown> } };
  // As in the Admin API: the profile's own JSON Schema replaces the converter's rendering.
  const profile = profileJsonSchema();
  delete profile['$schema'];
  if (doc.components?.schemas?.['ModsRecord'] === undefined) {
    throw new Error('The ModsRecord component is missing from the document.');
  }
  doc.components.schemas['ModsRecord'] = profile;
  return doc;
}

/**
 * The Public API (build plan §6.4, §6.6; ADR 0021): one Hono app for every `/api/v1` route,
 * anonymous, read-only, returning only published, public works and collections.
 */
export function createPublicApi(options: PublicApiOptions): Hono<PublicEnv> {
  const logger = options.logger ?? new Logger({ serviceName: 'public-api' });
  const searchFor = options.search ?? postgresSearch;
  let state: { db: Database; search: SearchPort; vectors: QueryVectors | undefined } | undefined;
  const app = new Hono<PublicEnv>();

  app.use('*', async (c, next) => {
    if (state === undefined) {
      const db = options.database();
      state = { db, search: searchFor(db), vectors: options.queryVectors?.() };
    }
    c.set('db', state.db);
    c.set('search', state.search);
    c.set('vectors', state.vectors);
    await next();
  });

  app.route(PUBLIC_BASE_PATH, routes());

  app.notFound((c) =>
    problem(c, 'not-found', `No route for ${c.req.method} ${c.req.path}.`, {
      cacheControl: CACHE_PUBLIC,
    }),
  );

  app.onError((error, c) => {
    if (error instanceof NotFoundError) {
      return problem(c, 'not-found', error.message, { cacheControl: CACHE_PUBLIC });
    }
    if (isDatabaseResuming(error) || isDatabaseResuming((error as { cause?: unknown }).cause)) {
      logger.warn('Database still resuming after retries', { path: c.req.path });
      return problem(c, 'database-resuming', 'Aurora is resuming from auto-pause.', {
        headers: { 'Retry-After': String(RESUME_RETRY_AFTER_SECONDS) },
      });
    }
    if (error instanceof HTTPException && error.status === 503) {
      return problem(c, 'search-unavailable', error.message, {
        headers: { 'Retry-After': String(SEARCH_RETRY_AFTER_SECONDS) },
      });
    }
    if (error instanceof HTTPException && error.status === 400) {
      return problem(c, 'bad-request', error.message, { cacheControl: CACHE_PUBLIC });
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
