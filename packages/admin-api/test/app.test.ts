import { handle } from '@hono/aws-lambda';
import type { Database } from '@cdl/db';
import { MODS_PROFILE_ID } from '@cdl/domain';
import { readFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminOpenApiDocument, RESUME_RETRY_AFTER_SECONDS } from '../src/index.js';
import { ADMIN_OPENAPI_FILE } from '../src/document.js';
import {
  appFor,
  callerFor,
  createTestApi,
  DOCUMENT,
  expectResponse,
  USERS,
  type TestApi,
} from './support.js';

/** A database whose every query fails with `error`. */
function failingDatabase(error: Error): Database {
  const fail = (): never => {
    throw error;
  };
  return new Proxy({} as Database, { get: () => fail });
}

describe('openapi/admin.json', () => {
  it('is current (run `npm run emit-openapi -w @cdl/admin-api` after changing routes)', async () => {
    const options = (await resolveConfig(ADMIN_OPENAPI_FILE)) ?? {};
    const expected = await format(JSON.stringify(adminOpenApiDocument()), {
      ...options,
      filepath: ADMIN_OPENAPI_FILE,
    });
    expect(readFileSync(ADMIN_OPENAPI_FILE, 'utf8')).toBe(expected);
  });

  it('is OpenAPI 3.1 under /api/admin/v1 with the profile as the ModsRecord schema', () => {
    expect(DOCUMENT).toMatchObject({
      openapi: '3.1.0',
      servers: [{ url: '/api/admin/v1' }],
      components: {
        securitySchemes: { cognito: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
    });
    const mods = DOCUMENT.components.schemas['ModsRecord'] as Record<string, unknown>;
    expect(mods['$id']).toBe(MODS_PROFILE_ID);
    expect(mods['required']).toEqual(['titleInfo']);
  });

  it('marks If-Match as required wherever it is accepted', () => {
    const ifMatch = Object.values(DOCUMENT.paths)
      .flatMap((item) => Object.values(item))
      .flatMap((op) => (op['parameters'] ?? []) as { name: string; required?: boolean }[])
      .filter((p) => p.name === 'if-match');
    expect(ifMatch).toHaveLength(6);
    expect(ifMatch.every((p) => p.required === true)).toBe(true);
  });
});

describe('reference routes', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await createTestApi();
  });
  afterAll(async () => {
    await api.close();
  });

  it('serves the MODS profile JSON Schema', async () => {
    const schema = await expectResponse(
      await api.as(USERS.viewer).request('GET', '/profile'),
      'GET',
      '/profile',
      200,
    );
    expect(schema).toMatchObject({ $id: MODS_PROFILE_ID, type: 'object' });
  });

  it('serves coded terms by scheme and rejects unknown schemes', async () => {
    const { items } = await expectResponse<{ items: { code: string; label: string }[] }>(
      await api.as(USERS.viewer).request('GET', '/coded-terms/rights_statement'),
      'GET',
      '/coded-terms/rights_statement',
      200,
    );
    expect(items[0]).toMatchObject({ code: 'InC', label: 'In Copyright' });
    await expectResponse(
      await api.as(USERS.viewer).request('GET', '/coded-terms/colors'),
      'GET',
      '/coded-terms/colors',
      400,
    );
  });

  it('answers unknown routes with a 404 problem', async () => {
    const response = await api.as(USERS.admin).request('GET', '/nothing-here');
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
  });
});

describe('failures', () => {
  it('answers 503 with Retry-After while Aurora is still resuming', async () => {
    const resuming = Object.assign(new Error('The database is resuming'), {
      name: 'DatabaseResumingException',
    });
    const caller = callerFor(
      appFor(() => failingDatabase(new Error('Failed query', { cause: resuming }))),
      USERS.viewer,
    );
    const response = await caller.request('GET', '/works');
    expect(response.headers.get('retry-after')).toBe(String(RESUME_RETRY_AFTER_SECONDS));
    const body = await expectResponse<{ type: string }>(response, 'GET', '/works', 503);
    expect(body.type).toBe('urn:cdl:problem:database-resuming');
  });

  it('answers 500 without leaking internals for anything unexpected', async () => {
    const caller = callerFor(
      appFor(() => failingDatabase(new Error('secret connection string'))),
      USERS.viewer,
    );
    const response = await caller.request('GET', '/works');
    const body = await expectResponse<{ type: string; detail: string }>(
      response,
      'GET',
      '/works',
      500,
    );
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('creates the database once per app, on first use', async () => {
    let created = 0;
    const app = appFor(() => {
      created += 1;
      return failingDatabase(new Error('x'));
    });
    expect(created).toBe(0);
    await callerFor(app, USERS.viewer).request('GET', '/works');
    await callerFor(app, USERS.viewer).request('GET', '/works');
    expect(created).toBe(1);
  });
});

describe('Lambda adapter', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await createTestApi();
  });
  afterAll(async () => {
    await api.close();
  });

  /** An HTTP API payload v2 event as API Gateway sends it after the JWT authorizer. */
  function event(method: string, path: string, claims?: Record<string, unknown>) {
    return {
      version: '2.0',
      routeKey: `${method} ${path}`,
      rawPath: path,
      rawQueryString: '',
      headers: { host: 'abc.execute-api.us-east-1.amazonaws.com', authorization: 'Bearer x' },
      requestContext: {
        accountId: '123456789012',
        apiId: 'abc',
        domainName: 'abc.execute-api.us-east-1.amazonaws.com',
        domainPrefix: 'abc',
        http: { method, path, protocol: 'HTTP/1.1', sourceIp: '192.0.2.1', userAgent: 'test' },
        requestId: 'req-1',
        routeKey: `${method} ${path}`,
        stage: '$default',
        time: '08/Oct/2026:12:00:00 +0000',
        timeEpoch: 1791460800000,
        ...(claims !== undefined ? { authorizer: { jwt: { claims, scopes: null } } } : {}),
      },
      isBase64Encoded: false,
    };
  }

  it('reads the JWT claims from the payload v2 event', async () => {
    const handler = handle(appFor(() => api.db));
    const ok = (await handler(
      event('GET', '/api/admin/v1/me', USERS.editor) as never,
      {} as never,
    )) as { statusCode: number; body: string };
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ username: 'ed', role: 'editor' });
    const anonymous = (await handler(event('GET', '/api/admin/v1/me') as never, {} as never)) as {
      statusCode: number;
    };
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('outbox relay nudge (S11a)', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await createTestApi();
  });
  afterAll(async () => {
    await api.close();
  });

  it('nudges after successful writes only', async () => {
    let nudges = 0;
    const app = appFor(
      () => api.db,
      undefined,
      undefined,
      () => {
        nudges += 1;
        return Promise.resolve();
      },
    );
    const editor = callerFor(app, USERS.editor);
    const created = await editor.request('POST', '/collections', {
      body: { slug: 'nudged', title: 'Nudged' },
    });
    expect(created.status).toBe(201);
    expect(nudges).toBe(1);
    await editor.request('GET', '/collections');
    expect(nudges).toBe(1);
    const conflict = await editor.request('POST', '/collections', {
      body: { slug: 'nudged', title: 'Again' },
    });
    expect(conflict.status).toBe(409);
    expect(nudges).toBe(1);
  });

  it('answers the write even when the nudge fails', async () => {
    const app = appFor(
      () => api.db,
      undefined,
      undefined,
      () => Promise.reject(new Error('down')),
    );
    const response = await callerFor(app, USERS.editor).request('POST', '/collections', {
      body: { slug: 'nudge-fails', title: 'Still saved' },
    });
    expect(response.status).toBe(201);
  });
});
