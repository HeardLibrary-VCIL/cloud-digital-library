import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  hasRole,
  highestRole,
  parseGroups,
  principalFromClaims,
  ROLE_EXTENSION,
  ROLES,
  type Role,
} from '../src/index.js';
import {
  claimsFor,
  createTestApi,
  DOCUMENT,
  expectResponse,
  MISSING_ID,
  USERS,
  type TestApi,
} from './support.js';

describe('claims', () => {
  it.each([
    ['[admin editor]', ['admin', 'editor']],
    ['[viewer]', ['viewer']],
    ['[]', []],
    ['editor', ['editor']],
    ['admin,viewer', ['admin', 'viewer']],
    ['["admin", "editor"]', ['admin', 'editor']],
    [
      ['viewer', 7, 'editor'],
      ['viewer', 'editor'],
    ],
    [undefined, []],
    [42, []],
  ] as const)('parses cognito:groups %j', (value, expected) => {
    expect(parseGroups(value)).toEqual(expected);
  });

  it('ranks viewer < editor < admin and ignores unknown groups', () => {
    expect(highestRole(['viewer', 'admin'])).toBe('admin');
    expect(highestRole(['editor', 'staff'])).toBe('editor');
    expect(highestRole(['staff'])).toBeNull();
    const editor = principalFromClaims(USERS.editor);
    expect(editor).toBeDefined();
    if (!editor) return;
    expect(ROLES.map((role) => hasRole(editor, role))).toEqual([true, true, false]);
  });

  it('accepts only access tokens with a subject and a username', () => {
    expect(principalFromClaims(USERS.viewer)).toEqual({
      sub: 'sub-vi',
      username: 'vi',
      groups: ['viewer'],
      role: 'viewer',
    });
    expect(principalFromClaims(claimsFor('x', ['admin'], { token_use: 'id' }))).toBeUndefined();
    expect(principalFromClaims(claimsFor('x', ['admin'], { username: undefined }))).toBeUndefined();
    expect(principalFromClaims(claimsFor('x', ['admin'], { sub: 3 }))).toBeUndefined();
    expect(principalFromClaims(undefined)).toBeUndefined();
  });
});

/** Every documented operation, with sample path parameters. */
const OPERATIONS = Object.entries(DOCUMENT.paths).flatMap(([template, item]) =>
  Object.entries(item).map(([method, operation]) => ({
    method: method.toUpperCase(),
    template,
    path: template.replace('{scheme}', 'license').replace(/\{[^}]+\}/g, MISSING_ID),
    role: operation[ROLE_EXTENSION] as Role | null,
  })),
);

describe('authorization on every operation', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await createTestApi();
  });
  afterAll(async () => {
    await api.close();
  });

  it('documents a minimum role (or null) and the bearer scheme for each operation', () => {
    expect(OPERATIONS.length).toBe(41);
    for (const { method, template, role } of OPERATIONS) {
      expect([null, ...ROLES], `${method} ${template}`).toContain(role);
      const operation = DOCUMENT.paths[template]?.[method.toLowerCase()];
      expect(operation?.['security'], `${method} ${template}`).toEqual([{ cognito: [] }]);
    }
  });

  it.each(OPERATIONS)('$method $template: 401 without verified claims', async (op) => {
    const body = await expectResponse<{ type: string }>(
      await api.as(undefined).request(op.method, op.path, { body: {} }),
      op.method,
      op.path,
      401,
    );
    expect(body.type).toBe('urn:cdl:problem:unauthorized');
    // An ID token passes the authorizer (same audience) but is refused by the handler.
    const idToken = claimsFor('ada', ['admin'], { token_use: 'id' });
    expect((await api.as(idToken).request(op.method, op.path, { body: {} })).status).toBe(401);
  });

  it.each(OPERATIONS.filter((op) => op.role !== null))(
    '$method $template: 403 below $role',
    async (op) => {
      const below = op.role === null ? [] : ROLES.slice(0, ROLES.indexOf(op.role));
      for (const user of [USERS.none, ...below.map((role) => USERS[role])]) {
        const body = await expectResponse<{ type: string }>(
          await api.as(user).request(op.method, op.path, { body: {} }),
          op.method,
          op.path,
          403,
        );
        expect(body.type).toBe('urn:cdl:problem:forbidden');
      }
    },
  );

  it.each(OPERATIONS)('$method $template: not 401/403 at its minimum role', async (op) => {
    const user = op.role === null ? USERS.none : USERS[op.role];
    const response = await api.as(user).request(op.method, op.path, { body: {} });
    expect([401, 403]).not.toContain(response.status);
  });
});

describe('GET /me', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await createTestApi();
  });
  afterAll(async () => {
    await api.close();
  });

  it('returns the caller, even without any group', async () => {
    expect(
      await expectResponse(await api.as(USERS.none).request('GET', '/me'), 'GET', '/me', 200),
    ).toEqual({ sub: 'sub-nobody', username: 'nobody', groups: [], role: null });
    const both = claimsFor('boss', ['editor', 'admin']);
    expect(
      await expectResponse(await api.as(both).request('GET', '/me'), 'GET', '/me', 200),
    ).toEqual({ sub: 'sub-boss', username: 'boss', groups: ['editor', 'admin'], role: 'admin' });
  });
});
