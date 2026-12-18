import {
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uiContentSecurityPolicy } from '../../infra/lib/stacks/edge-stack.js';
import { required, StaffUsers, type StaffUser } from './support/staff.js';
import {
  awsClientConfig,
  deploymentTarget,
  fetchWithRetry,
  stackOutputs,
  stageUnderTest,
} from './support/stage.js';

/**
 * Slice S8 against a deployed stage, below the browser (tests/e2e drives the UI itself): the UI
 * is served from the ui bucket with its CSP and SPA routing, config.json names this stage's
 * pool, the client's OAuth settings name this distribution, managed login answers the PKCE
 * authorize request, and the Admin API answers on the same origin under /api/admin/*.
 */

const stage = stageUnderTest();
const run = `ui${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;

let uiUrl: string;
let cognitoDomain: string;
/** Where presigned uploads go: the stage ingest bucket (S9, ADR 0028). */
let uploadOrigin: string;
let userPoolId: string;
let clientId: string;
let users: StaffUsers;
let editor: StaffUser;
let editorToken: string;
const createdWorks: { id: string; etag: string }[] = [];

const ui = (path: string, init?: RequestInit) => fetchWithRetry(new URL(path, uiUrl).href, init);

/** Calls the Admin API through CloudFront; retries 503 while Aurora resumes. */
async function api(path: string, init: RequestInit & { token?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.token !== undefined) headers.set('authorization', `Bearer ${init.token}`);
  for (let attempt = 0; ; attempt += 1) {
    const response = await ui(`/api/admin/v1${path}`, { ...init, headers });
    if (response.status !== 503 || attempt >= 6) return response;
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

beforeAll(async () => {
  const [data, edge] = await Promise.all([
    stackOutputs(stage, 'Data'),
    stackOutputs(stage, 'Edge'),
  ]);
  uiUrl = required(edge, 'AdminUiUrl');
  cognitoDomain = required(edge, 'CognitoDomainUrl');
  uploadOrigin = `https://${required(data, 'IngestBucketName')}.s3.${deploymentTarget.region}.amazonaws.com`;
  userPoolId = required(data, 'UserPoolId');
  clientId = required(data, 'AdminUiClientId');
  users = new StaffUsers(userPoolId, clientId, run);
  editor = await users.create('editor');
  editorToken = await users.accessToken(editor);
}, 120_000);

afterAll(async () => {
  if (createdWorks.length > 0) {
    const token = await users.accessToken(await users.create('admin'));
    for (const work of createdWorks) {
      await api(`/works/${work.id}`, {
        method: 'DELETE',
        token,
        headers: { 'if-match': work.etag },
      });
    }
  }
  await users.deleteAll();
}, 120_000);

describe('the staff UI on CloudFront', () => {
  it('serves index.html with the CSP, HSTS and no-cache', async () => {
    const response = await ui('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toBe(
      uiContentSecurityPolicy(cognitoDomain, uploadOrigin),
    );
    expect(response.headers.get('strict-transport-security')).toContain('max-age=63072000');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toContain('<div id="root"></div>');
  });

  it('answers app routes with index.html (SPA routing) and real files as themselves', async () => {
    for (const path of [`/works/${randomUUID()}`, '/collections', '/auth/callback?code=x']) {
      const response = await ui(path);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain('<div id="root"></div>');
    }
    const index = await (await ui('/')).text();
    const script = /src="(\/assets\/[^"]+\.js)"/.exec(index)?.[1];
    expect(script).toBeDefined();
    const asset = await ui(script ?? '');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(asset.headers.get('content-type')).toContain('javascript');
    expect((await ui('/assets/missing-file.js')).status).toBe(403);
  });

  it('publishes config.json for this stage and the third-party license notices', async () => {
    const config = (await (await ui('/config.json')).json()) as Record<string, unknown>;
    expect(config).toEqual({
      stage,
      region: deploymentTarget.region,
      userPoolId,
      clientId,
      cognitoDomain,
    });
    const notices = await ui('/third-party-licenses.txt');
    expect(notices.status).toBe(200);
    const text = await notices.text();
    expect(text).toContain('react@');
    expect(text).toContain('@base-ui/react@');
    expect(text).toContain('Apache License');
  });
});

describe('sign-in configuration', () => {
  it('lets the UI client use the code flow with this distribution only', async () => {
    const cognito = new CognitoIdentityProviderClient(awsClientConfig);
    const { UserPoolClient: client } = await cognito.send(
      new DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: clientId }),
    );
    expect(client).toMatchObject({
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthFlows: ['code'],
      SupportedIdentityProviders: ['COGNITO'],
    });
    expect(client?.ClientSecret).toBeUndefined();
    expect(client?.AllowedOAuthScopes?.sort()).toEqual(['email', 'openid', 'profile']);
    expect(client?.CallbackURLs).toContain(`${uiUrl}auth/callback`);
    expect(client?.LogoutURLs).toContain(`${uiUrl}signed-out`);
    if (stage.startsWith('dev-')) {
      expect(client?.CallbackURLs).toContain('http://localhost:5173/auth/callback');
    } else {
      expect(client?.CallbackURLs?.some((url) => url.includes('localhost'))).toBe(false);
    }
    // The Data stack's own settings survived the OAuth update.
    expect(client?.ExplicitAuthFlows).toEqual(
      expect.arrayContaining(['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH']),
    );
    expect(client?.EnableTokenRevocation).toBe(true);
  });

  it('serves managed login for a PKCE authorize request and refuses foreign redirects', async () => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = (redirectUri: string) =>
      `${cognitoDomain}/oauth2/authorize?${new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        scope: 'openid email profile',
        redirect_uri: redirectUri,
        state: randomUUID(),
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()}`;

    const good = await fetchWithRetry(authorize(`${uiUrl}auth/callback`));
    expect(good.status).toBe(302);
    const login = good.headers.get('location') ?? '';
    expect(new URL(login, cognitoDomain).pathname).toBe('/login');
    const page = await fetchWithRetry(new URL(login, cognitoDomain).href);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');

    const evil = await fetchWithRetry(authorize('https://evil.example/auth/callback'));
    const target = evil.headers.get('location') ?? '';
    expect(target).not.toContain('evil.example');
    expect(target).toContain('error');
  });
});

describe('the Admin API on the UI origin', () => {
  it('requires a token (401 from the authorizer) and answers 200 with one', async () => {
    expect((await api('/me')).status).toBe(401);
    const me = await api('/me', { token: editorToken });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ username: editor.username, role: 'editor' });
    expect(me.headers.get('cache-control')).toBeNull();
    expect(me.headers.get('x-cache')).not.toMatch(/^Hit/);
  });

  it('forwards bodies, If-Match and ETag, and keeps API 404s (no SPA fallback)', async () => {
    const created = await api('/works', {
      method: 'POST',
      token: editorToken,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accessionNumber: `${run}-work`,
        mods: { titleInfo: [{ title: `UI integration ${run}` }] },
      }),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('"1"');
    const { id } = (await created.json()) as { id: string };
    createdWorks.push({ id, etag: '"1"' });

    const stale = await api(`/works/${id}`, {
      method: 'PATCH',
      token: editorToken,
      headers: { 'content-type': 'application/json', 'if-match': '"7"' },
      body: JSON.stringify({ visibility: 'public' }),
    });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"1"');

    const updated = await api(`/works/${id}`, {
      method: 'PATCH',
      token: editorToken,
      headers: { 'content-type': 'application/json', 'if-match': '"1"' },
      body: JSON.stringify({ visibility: 'public' }),
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get('etag')).toBe('"2"');
    createdWorks[0] = { id, etag: '"2"' };

    const search = await api(`/works?q=${encodeURIComponent(run)}`, { token: editorToken });
    expect(((await search.json()) as { items: { id: string }[] }).items.map((w) => w.id)).toEqual([
      id,
    ]);
    const fileSets = await api(`/works/${id}/file-sets`, { token: editorToken });
    expect(await fileSets.json()).toEqual({ items: [] });

    const missing = await api('/nope', { token: editorToken });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type') ?? '').not.toContain('text/html');
  });
});
