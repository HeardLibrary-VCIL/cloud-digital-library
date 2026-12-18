import { Logger } from '@aws-lambda-powertools/logger';
import type { Database } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import type { ModsRecord } from '@cdl/domain';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import {
  createAdminApi,
  ADMIN_BASE_PATH,
  type IngestPorts,
  type JobPorts,
  type Role,
} from '../src/index.js';
import { ADMIN_OPENAPI_FILE } from '../src/document.js';

/**
 * Handler tests call the real Hono app with PGlite behind it and claims shaped like those the
 * HTTP API JWT authorizer passes in a payload v2 event. Every JSON response is also checked
 * against the committed OpenAPI document (contract test).
 */

export const MISSING_ID = '01890000-0000-7000-8000-000000000000';

export const RECORD: ModsRecord = {
  titleInfo: [{ title: 'Flatirons from Chautauqua' }],
  originInfo: { dateCreated: '1898~' },
  subject: [{ kind: 'topic', value: 'Mountains' }],
};

/** Access-token claims as the HTTP API passes them (groups flattened to `[a b]`). */
export function claimsFor(
  username: string,
  groups: readonly string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sub: `sub-${username}`,
    username,
    token_use: 'access',
    client_id: 'test-client',
    scope: 'aws.cognito.signin.user.admin',
    ...(groups.length > 0 ? { 'cognito:groups': `[${groups.join(' ')}]` } : {}),
    ...overrides,
  };
}

export const USERS = {
  admin: claimsFor('ada', ['admin']),
  editor: claimsFor('ed', ['editor']),
  viewer: claimsFor('vi', ['viewer']),
  none: claimsFor('nobody', []),
} as const satisfies Record<Role | 'none', Record<string, unknown>>;

export interface Caller {
  request(
    method: string,
    path: string,
    options?: { body?: unknown; headers?: Record<string, string>; rawBody?: string },
  ): Promise<Response>;
}

export interface TestApi {
  readonly db: Database;
  as(claims: Record<string, unknown> | undefined): Caller;
  close(): Promise<void>;
}

export function appFor(
  database: () => Database,
  ingest?: () => IngestPorts,
  jobs?: () => JobPorts,
  afterWrite?: () => Promise<void>,
) {
  return createAdminApi({
    database,
    ...(ingest !== undefined ? { ingest } : {}),
    ...(jobs !== undefined ? { jobs } : {}),
    ...(afterWrite !== undefined ? { afterWrite } : {}),
    logger: new Logger({ logLevel: 'SILENT' }),
  });
}

export function callerFor(
  app: ReturnType<typeof appFor>,
  claims?: Record<string, unknown>,
): Caller {
  return {
    request: async (method, path, options = {}) => {
      const headers: Record<string, string> = { ...options.headers };
      let body: string | undefined = options.rawBody;
      if (options.body !== undefined && method !== 'GET' && method !== 'HEAD') {
        headers['content-type'] ??= 'application/json';
        body = JSON.stringify(options.body);
      }
      const env = {
        event: {
          requestContext: {
            requestId: 'test-request',
            authorizer: claims !== undefined ? { jwt: { claims } } : {},
          },
        },
      };
      const url = path.startsWith('/') ? `http://localhost${ADMIN_BASE_PATH}${path}` : path;
      return app.request(url, { method, headers, ...(body !== undefined ? { body } : {}) }, env);
    },
  };
}

/**
 * A fresh database and app; `ingest` and `jobs` build the batch and export/import routes' ports
 * over that database.
 */
export async function createTestApi(
  ingest?: (db: Database) => IngestPorts,
  jobs?: (db: Database) => JobPorts,
): Promise<TestApi> {
  const t: TestDatabase = await createTestDatabase();
  const app = appFor(() => t.db, ingest && (() => ingest(t.db)), jobs && (() => jobs(t.db)));
  return { db: t.db, as: (claims) => callerFor(app, claims), close: () => t.close() };
}

// --- contract checks against openapi/admin.json ---

interface Operation {
  readonly responses: Record<
    string,
    { readonly content?: Record<string, { readonly schema: unknown }> }
  >;
}

export const DOCUMENT = JSON.parse(readFileSync(ADMIN_OPENAPI_FILE, 'utf8')) as {
  paths: Record<string, Record<string, Operation & Record<string, unknown>>>;
  components: { schemas: Record<string, unknown> };
};

const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ ...DOCUMENT, $id: 'admin.json' });

/** The OpenAPI path template matching a concrete path, e.g. `/works/{id}`. */
function templateOf(path: string): string {
  const bare = path.split('?')[0] ?? path;
  // A literal path (`/works/publish`) wins over a template it also matches (`/works/{id}`).
  const template =
    DOCUMENT.paths[bare] !== undefined
      ? bare
      : Object.keys(DOCUMENT.paths).find((candidate) =>
          new RegExp(`^${candidate.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(bare),
        );
  if (template === undefined) throw new Error(`no operation for ${path}`);
  return template;
}

/**
 * Asserts the status and that the body matches the documented response schema, and returns the
 * parsed body.
 */
export async function expectResponse<T = Record<string, unknown>>(
  response: Response,
  method: string,
  path: string,
  status: number,
): Promise<T> {
  const text = await response.text();
  expect(response.status, `${method} ${path}: ${text}`).toBe(status);
  const template = templateOf(path);
  const documented = DOCUMENT.paths[template]?.[method.toLowerCase()]?.responses[String(status)];
  expect(documented, `${method} ${template} documents ${status}`).toBeDefined();
  const [mediaType] = Object.keys(documented?.content ?? {});
  if (mediaType === undefined) {
    expect(text).toBe('');
    return undefined as T;
  }
  expect(response.headers.get('content-type')).toContain(mediaType);
  const body = JSON.parse(text) as T;
  const pointer = `/paths/${template.replaceAll('~', '~0').replaceAll('/', '~1')}/${method.toLowerCase()}/responses/${status}/content/${mediaType.replace('/', '~1')}/schema`;
  const validate = ajv.getSchema(
    `admin.json#${pointer.split('/').map(encodeURIComponent).join('/')}`,
  );
  if (!validate) throw new Error(`no schema at ${pointer}`);
  expect(
    validate(body) ? [] : validate.errors,
    `${method} ${path} body matches the document`,
  ).toEqual([]);
  return body;
}
