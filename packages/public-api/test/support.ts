import { Logger } from '@aws-lambda-powertools/logger';
import {
  createCollection,
  createWork,
  updateWork,
  type Collection,
  type Database,
  type Visibility,
} from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import type { ModsRecord } from '@cdl/domain';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { createPublicApi, PUBLIC_BASE_PATH } from '../src/index.js';
import { PUBLIC_OPENAPI_FILE } from '../src/document.js';
import type { QueryVectors } from '../src/query-vectors.js';

/**
 * Handler tests call the real Hono app with PGlite behind it, as an anonymous caller. Every
 * JSON response is also checked against the committed OpenAPI document (contract test).
 */

export const MISSING_ID = '01890000-0000-7000-8000-000000000000';
const actor = { username: 'cataloger' };

export function appFor(database: () => Database, vectors?: QueryVectors) {
  return createPublicApi({
    database,
    logger: new Logger({ logLevel: 'SILENT' }),
    ...(vectors !== undefined ? { queryVectors: () => vectors } : {}),
  });
}

export interface TestApi {
  readonly db: Database;
  get(path: string): Response | Promise<Response>;
  close(): Promise<void>;
}

export function getterFor(app: ReturnType<typeof appFor>) {
  return (path: string) =>
    app.request(
      `http://localhost${PUBLIC_BASE_PATH}${path}`,
      { method: 'GET' },
      {
        event: { requestContext: { requestId: 'test-request' } },
      },
    );
}

export async function createTestApi(vectors?: QueryVectors): Promise<TestApi> {
  const t: TestDatabase = await createTestDatabase();
  const app = appFor(() => t.db, vectors);
  return { db: t.db, get: getterFor(app), close: () => t.close() };
}

/** Creates a work through the repository (revision, document, outbox) and publishes it. */
export async function addWork(
  db: Database,
  accessionNumber: string,
  mods: ModsRecord,
  options: { visibility?: Visibility; published?: boolean } = {},
): Promise<string> {
  const work = await createWork(
    db,
    { accessionNumber, mods, visibility: options.visibility ?? 'public' },
    actor,
  );
  await updateWork(db, work.id, 1, { published: options.published ?? true }, actor);
  return work.id;
}

export async function addCollection(
  db: Database,
  slug: string,
  options: { published?: boolean; visibility?: Visibility; featured?: boolean } = {},
): Promise<Collection> {
  return createCollection(
    db,
    {
      slug,
      title: `Collection ${slug}`,
      published: options.published ?? true,
      visibility: options.visibility ?? 'public',
      featured: options.featured ?? false,
    },
    actor,
  );
}

export { actor };

// --- contract checks against openapi/public.json ---

interface Operation {
  readonly responses: Record<
    string,
    { readonly content?: Record<string, { readonly schema: unknown }> }
  >;
}

export const DOCUMENT = JSON.parse(readFileSync(PUBLIC_OPENAPI_FILE, 'utf8')) as {
  paths: Record<string, Record<string, Operation & Record<string, unknown>>>;
  components: { schemas: Record<string, unknown> };
};

const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ ...DOCUMENT, $id: 'public.json' });

function templateOf(path: string): string {
  const bare = path.split('?')[0] ?? path;
  const template = Object.keys(DOCUMENT.paths).find((candidate) =>
    new RegExp(`^${candidate.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(bare),
  );
  if (template === undefined) throw new Error(`no operation for ${path}`);
  return template;
}

/** Asserts the status and that the body matches the documented schema; returns the body. */
export async function expectResponse<T = Record<string, unknown>>(
  response: Response,
  path: string,
  status: number,
): Promise<T> {
  const text = await response.text();
  expect(response.status, `GET ${path}: ${text}`).toBe(status);
  const template = templateOf(path);
  const documented = DOCUMENT.paths[template]?.['get']?.responses[String(status)];
  expect(documented, `GET ${template} documents ${status}`).toBeDefined();
  const [mediaType] = Object.keys(documented?.content ?? {});
  if (mediaType === undefined) throw new Error(`GET ${template} ${status} has no content`);
  expect(response.headers.get('content-type')).toContain(mediaType);
  const body = JSON.parse(text) as T;
  const pointer = `/paths/${template.replaceAll('~', '~0').replaceAll('/', '~1')}/get/responses/${status}/content/${mediaType.replace('/', '~1')}/schema`;
  const validate = ajv.getSchema(
    `public.json#${pointer.split('/').map(encodeURIComponent).join('/')}`,
  );
  if (!validate) throw new Error(`no schema at ${pointer}`);
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  return body;
}
