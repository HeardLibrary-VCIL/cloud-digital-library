import { handle } from '@hono/aws-lambda';
import type { Database } from '@cdl/db';
import { MODS_PROFILE_ID } from '@cdl/domain';
import { readFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { describe, expect, it } from 'vitest';
import { publicOpenApiDocument, RESUME_RETRY_AFTER_SECONDS } from '../src/index.js';
import { PUBLIC_OPENAPI_FILE } from '../src/document.js';
import { appFor, DOCUMENT, expectResponse, getterFor } from './support.js';

/** A database whose every query fails with `error`. */
function failingDatabase(error: Error): Database {
  const fail = (): never => {
    throw error;
  };
  return new Proxy({} as Database, { get: () => fail });
}

describe('openapi/public.json', () => {
  it('is current (run `npm run emit-openapi -w @cdl/public-api` after changing routes)', async () => {
    const options = (await resolveConfig(PUBLIC_OPENAPI_FILE)) ?? {};
    const expected = await format(JSON.stringify(publicOpenApiDocument()), {
      ...options,
      filepath: PUBLIC_OPENAPI_FILE,
    });
    expect(readFileSync(PUBLIC_OPENAPI_FILE, 'utf8')).toBe(expected);
  });

  it('is OpenAPI 3.1 under /api/v1: anonymous GET operations only', () => {
    expect(DOCUMENT).toMatchObject({ openapi: '3.1.0', servers: [{ url: '/api/v1' }] });
    const operations = Object.entries(DOCUMENT.paths).flatMap(([path, item]) =>
      Object.entries(item).map(([method, op]) => ({ path, method, security: op['security'] })),
    );
    expect(operations.map((o) => `${o.method} ${o.path}`).sort()).toEqual([
      'get /collections',
      'get /collections/{id}',
      'get /health',
      'get /iiif/collections/{id}',
      'get /iiif/manifests/{id}',
      'get /search',
      'get /search/facets/{facet}',
      'get /suggest',
      'get /works/{id}',
    ]);
    expect(operations.every((o) => Array.isArray(o.security) && o.security.length === 0)).toBe(
      true,
    );
    expect('securitySchemes' in (DOCUMENT.components as Record<string, unknown>)).toBe(false);
    const mods = DOCUMENT.components.schemas['ModsRecord'] as Record<string, unknown>;
    expect(mods['$id']).toBe(MODS_PROFILE_ID);
  });
});

describe('GET /health', () => {
  it('answers without touching the database, never cached', async () => {
    const get = getterFor(appFor(() => failingDatabase(new Error('must not be called'))));
    const response = await get('/health');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await expectResponse(response, '/health', 200)).toEqual({ status: 'ok' });
  });
});

describe('errors', () => {
  it('answers 404 problems for unknown routes', async () => {
    const get = getterFor(appFor(() => failingDatabase(new Error('unused'))));
    const response = await get('/nope');
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(await response.json()).toMatchObject({ type: 'urn:cdl:problem:not-found' });
  });

  it('answers 503 with Retry-After while Aurora resumes, never cached', async () => {
    const resuming = Object.assign(new Error('resuming'), { name: 'DatabaseResumingException' });
    const get = getterFor(appFor(() => failingDatabase(resuming)));
    const response = await get('/search?q=x');
    expect(response.headers.get('retry-after')).toBe(String(RESUME_RETRY_AFTER_SECONDS));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await expectResponse(response, '/search', 503)).toMatchObject({
      type: 'urn:cdl:problem:database-resuming',
    });
  });

  it('logs and hides unexpected errors (500, never cached)', async () => {
    const get = getterFor(appFor(() => failingDatabase(new Error('secret detail'))));
    const response = await get('/works/01890000-0000-7000-8000-000000000000');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await expectResponse(response, '/works/{id}', 500);
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});

describe('Lambda adapter', () => {
  it('serves HTTP API payload v2 events', async () => {
    const handler = handle(appFor(() => failingDatabase(new Error('unused'))));
    const result = (await handler(
      {
        version: '2.0',
        routeKey: 'GET /api/v1/health',
        rawPath: '/api/v1/health',
        rawQueryString: '',
        headers: { host: 'example.execute-api.us-east-1.amazonaws.com' },
        requestContext: {
          http: {
            method: 'GET',
            path: '/api/v1/health',
            protocol: 'HTTP/1.1',
            sourceIp: '1.2.3.4',
          },
          requestId: 'r',
          routeKey: 'GET /api/v1/health',
          stage: '$default',
        },
        isBase64Encoded: false,
      } as never,
      {} as never,
    )) as { statusCode: number; body: string };
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ status: 'ok' });
  });
});
