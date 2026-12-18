// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Session, SignInError } from '../src/auth/session.js';
import { CONFIG } from './config.js';

const ORIGIN = 'https://d111.cloudfront.net';
const ISSUER = `https://cognito-idp.us-east-1.amazonaws.com/${CONFIG.userPoolId}`;

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
    removeItem: (key: string) => map.delete(key),
  };
}

function b64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** An ID token as Cognito returns it (the signature is not checked by the client). */
function idToken(nonce: string, now: number): string {
  const iat = Math.floor(now / 1000);
  return [
    b64url({ alg: 'RS256', kid: 'k' }),
    b64url({
      iss: ISSUER,
      aud: CONFIG.clientId,
      sub: 'u',
      nonce,
      iat,
      exp: iat + 3600,
      token_use: 'id',
    }),
    'c2lnbmF0dXJl',
  ].join('.');
}

function setup(now = Date.now()) {
  const storage = memoryStorage();
  const redirect = vi.fn<(url: string) => void>();
  const tokenRequests: URLSearchParams[] = [];
  let clock = now;
  const responses: (() => Response)[] = [];
  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : '');
    tokenRequests.push(new URLSearchParams([['url', url], ...body]));
    const next = responses.shift();
    if (next === undefined) return Promise.reject(new Error(`unexpected request to ${url}`));
    return Promise.resolve(next());
  });
  const session = new Session(CONFIG, {
    storage,
    origin: ORIGIN,
    redirect,
    now: () => clock,
    fetch: fetchImpl,
  });
  return {
    session,
    storage,
    redirect,
    tokenRequests,
    respond: (fn: () => Response) => responses.push(fn),
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const tokenJson = (body: object) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

async function signedIn(t: ReturnType<typeof setup>) {
  await t.session.signIn('/works?q=x');
  const authorize = new URL(t.redirect.mock.calls[0]?.[0] ?? '');
  const state = authorize.searchParams.get('state') ?? '';
  const nonce = authorize.searchParams.get('nonce') ?? '';
  t.respond(() =>
    tokenJson({
      access_token: 'access-1',
      id_token: idToken(nonce, t.now()),
      refresh_token: 'refresh-1',
      token_type: 'Bearer',
      expires_in: 3600,
    }),
  );
  const returnTo = await t.session.completeSignIn(
    new URL(`${ORIGIN}/auth/callback?code=the-code&state=${state}`),
  );
  return { authorize, returnTo };
}

describe('Session (authorization code + PKCE)', () => {
  it('sends the browser to managed login with S256 PKCE, state and nonce', async () => {
    const t = setup();
    await t.session.signIn('/works');
    const url = new URL(t.redirect.mock.calls[0]?.[0] ?? '');
    expect(`${url.origin}${url.pathname}`).toBe(`${CONFIG.cognitoDomain}/oauth2/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CONFIG.clientId,
      response_type: 'code',
      redirect_uri: `${ORIGIN}/auth/callback`,
      scope: 'openid email profile',
      code_challenge_method: 'S256',
    });
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('state')).toBeTruthy();
    const pending = JSON.parse(t.storage.getItem('cdl.auth.pending') ?? '{}') as {
      verifier: string;
    };
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  });

  it('exchanges the code with the verifier and returns to the starting page', async () => {
    const t = setup();
    const { returnTo } = await signedIn(t);
    expect(returnTo).toBe('/works?q=x');
    const exchange = t.tokenRequests[0];
    expect(exchange?.get('url')).toBe(`${CONFIG.cognitoDomain}/oauth2/token`);
    expect(exchange?.get('grant_type')).toBe('authorization_code');
    expect(exchange?.get('code')).toBe('the-code');
    expect(exchange?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(exchange?.get('client_id')).toBe(CONFIG.clientId);
    expect(await t.session.getAccessToken()).toBe('access-1');
    // The refresh token survives a reload (sessionStorage); the access token stays in memory.
    expect(t.storage.getItem('cdl.auth.refresh')).toBe('refresh-1');
    expect([...t.storage.map.values()]).not.toContain('access-1');
    expect(t.storage.getItem('cdl.auth.pending')).toBeNull();
  });

  it('refuses a callback with a foreign state or without a pending sign-in', async () => {
    const t = setup();
    await t.session.signIn('/');
    await expect(
      t.session.completeSignIn(new URL(`${ORIGIN}/auth/callback?code=c&state=forged`)),
    ).rejects.toBeInstanceOf(SignInError);
    await expect(
      t.session.completeSignIn(new URL(`${ORIGIN}/auth/callback?code=c&state=x`)),
    ).rejects.toThrow('No sign-in is in progress');
    expect(t.tokenRequests).toHaveLength(0);
  });

  it('reports a managed-login error', async () => {
    const t = setup();
    await t.session.signIn('/');
    const state = new URL(t.redirect.mock.calls[0]?.[0] ?? '').searchParams.get('state') ?? '';
    await expect(
      t.session.completeSignIn(
        new URL(
          `${ORIGIN}/auth/callback?error=access_denied&error_description=nope&state=${state}`,
        ),
      ),
    ).rejects.toThrow('Sign-in failed: nope');
  });

  it('never returns to another origin after sign-in', async () => {
    for (const evil of [
      '//evil.example/x',
      'https://evil.example',
      '/\\evil.example',
      '/auth/callback',
    ]) {
      const t = setup();
      await t.session.signIn(evil);
      const pending = JSON.parse(t.storage.getItem('cdl.auth.pending') ?? '{}') as {
        returnTo: string;
      };
      expect(pending.returnTo, evil).toBe('/');
    }
  });

  it('refreshes shortly before expiry and forgets the session when refresh fails', async () => {
    const t = setup();
    await signedIn(t);
    t.advance(3600_000 - 30_000);
    t.respond(() =>
      tokenJson({ access_token: 'access-2', token_type: 'Bearer', expires_in: 3600 }),
    );
    expect(await t.session.getAccessToken()).toBe('access-2');
    expect(t.tokenRequests.at(-1)?.get('grant_type')).toBe('refresh_token');
    expect(t.tokenRequests.at(-1)?.get('refresh_token')).toBe('refresh-1');

    t.advance(3600_000);
    t.respond(
      () =>
        new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    expect(await t.session.getAccessToken()).toBeUndefined();
    expect(t.session.hasSession).toBe(false);
  });

  it('revokes the refresh token and ends the managed-login session on sign-out', async () => {
    const t = setup();
    await signedIn(t);
    t.respond(() => new Response(null, { status: 200 }));
    await t.session.signOut();
    expect(t.tokenRequests.at(-1)?.get('url')).toBe(`${CONFIG.cognitoDomain}/oauth2/revoke`);
    expect(t.tokenRequests.at(-1)?.get('token')).toBe('refresh-1');
    const logout = new URL(t.redirect.mock.calls.at(-1)?.[0] ?? '');
    expect(`${logout.origin}${logout.pathname}`).toBe(`${CONFIG.cognitoDomain}/logout`);
    expect(logout.searchParams.get('logout_uri')).toBe(`${ORIGIN}/signed-out`);
    expect(logout.searchParams.get('client_id')).toBe(CONFIG.clientId);
    expect(t.storage.getItem('cdl.auth.refresh')).toBeNull();
    expect(await t.session.getAccessToken()).toBeUndefined();
  });
});
