import * as oauth from 'oauth4webapi';
import type { UiConfig } from '../config.js';

/**
 * Staff sign-in (D1, ADR 0005, ADR 0024): the OAuth 2.0 authorization-code flow with PKCE
 * against the stage's Cognito managed login, for a public client (no secret).
 *
 * The access token (the Admin API's bearer, ADR 0019) lives in memory only. The refresh token
 * is kept in `sessionStorage`, so a reload keeps the user signed in while closing the tab signs
 * them out; tokens never go to `localStorage` or cookies.
 */

export const CALLBACK_PATH = '/auth/callback';
export const SIGNED_OUT_PATH = '/signed-out';
const SCOPES = 'openid email profile';
/** Refresh this many ms before the access token expires. */
const REFRESH_MARGIN_MS = 60_000;

const PENDING_KEY = 'cdl.auth.pending';
const REFRESH_KEY = 'cdl.auth.refresh';

export interface SessionEnvironment {
  readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** The page origin, e.g. `https://d111.cloudfront.net`. */
  readonly origin: string;
  /** Leaves the app for Cognito (`window.location.assign`). */
  readonly redirect: (url: string) => void;
  readonly now?: () => number;
  /** For tests; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

interface PendingSignIn {
  readonly verifier: string;
  readonly state: string;
  readonly nonce: string;
  readonly returnTo: string;
}

export class SignInError extends Error {
  override readonly name = 'SignInError';
}

/** Only same-origin paths may be returned to after sign-in (no open redirect). */
function safeReturnPath(path: string): string {
  return /^\/(?![/\\])/.test(path) && !path.startsWith(CALLBACK_PATH) ? path : '/';
}

export class Session {
  private readonly as: oauth.AuthorizationServer;
  private readonly client: oauth.Client;
  private readonly clientAuth = oauth.None();
  private accessToken: string | undefined;
  private expiresAt = 0;
  private refreshing: Promise<string | undefined> | undefined;

  constructor(
    private readonly config: UiConfig,
    private readonly env: SessionEnvironment,
  ) {
    const domain = config.cognitoDomain.replace(/\/$/, '');
    this.as = {
      issuer: `https://cognito-idp.${config.region}.amazonaws.com/${config.userPoolId}`,
      authorization_endpoint: `${domain}/oauth2/authorize`,
      token_endpoint: `${domain}/oauth2/token`,
      revocation_endpoint: `${domain}/oauth2/revoke`,
      end_session_endpoint: `${domain}/logout`,
    };
    this.client = { client_id: config.clientId };
  }

  private get options() {
    return this.env.fetch !== undefined ? { [oauth.customFetch]: this.env.fetch } : {};
  }

  private now(): number {
    return this.env.now?.() ?? Date.now();
  }

  get redirectUri(): string {
    return `${this.env.origin}${CALLBACK_PATH}`;
  }

  /** True when a token is held or can be refreshed without user interaction. */
  get hasSession(): boolean {
    return this.accessToken !== undefined || this.env.storage.getItem(REFRESH_KEY) !== null;
  }

  /** Sends the browser to managed login; it comes back to `CALLBACK_PATH`. */
  async signIn(returnTo: string): Promise<void> {
    const pending: PendingSignIn = {
      verifier: oauth.generateRandomCodeVerifier(),
      state: oauth.generateRandomState(),
      nonce: oauth.generateRandomNonce(),
      returnTo: safeReturnPath(returnTo),
    };
    this.env.storage.setItem(PENDING_KEY, JSON.stringify(pending));
    const url = new URL(this.as.authorization_endpoint ?? '');
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      scope: SCOPES,
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: await oauth.calculatePKCECodeChallenge(pending.verifier),
      code_challenge_method: 'S256',
    }).toString();
    this.env.redirect(url.toString());
  }

  /** Handles the callback URL: exchanges the code, returns the path to go back to. */
  async completeSignIn(callbackUrl: URL): Promise<string> {
    const raw = this.env.storage.getItem(PENDING_KEY);
    this.env.storage.removeItem(PENDING_KEY);
    if (raw === null) throw new SignInError('No sign-in is in progress; start again.');
    const pending = JSON.parse(raw) as PendingSignIn;
    let params: URLSearchParams;
    try {
      params = oauth.validateAuthResponse(this.as, this.client, callbackUrl, pending.state);
    } catch (error) {
      throw new SignInError(
        error instanceof oauth.AuthorizationResponseError
          ? `Sign-in failed: ${error.error_description ?? error.error}`
          : 'The sign-in response is invalid; start again.',
      );
    }
    const response = await oauth.authorizationCodeGrantRequest(
      this.as,
      this.client,
      this.clientAuth,
      params,
      this.redirectUri,
      pending.verifier,
      this.options,
    );
    const tokens = await oauth.processAuthorizationCodeResponse(this.as, this.client, response, {
      expectedNonce: pending.nonce,
      requireIdToken: true,
    });
    this.store(tokens);
    return pending.returnTo;
  }

  private store(tokens: oauth.TokenEndpointResponse): void {
    this.accessToken = tokens.access_token;
    this.expiresAt = this.now() + (tokens.expires_in ?? 3600) * 1000;
    if (tokens.refresh_token !== undefined) {
      this.env.storage.setItem(REFRESH_KEY, tokens.refresh_token);
    }
  }

  /** A current access token, refreshed when it is about to expire; undefined when signed out. */
  async getAccessToken(): Promise<string | undefined> {
    if (this.accessToken !== undefined && this.now() < this.expiresAt - REFRESH_MARGIN_MS) {
      return this.accessToken;
    }
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async refresh(): Promise<string | undefined> {
    const refreshToken = this.env.storage.getItem(REFRESH_KEY);
    if (refreshToken === null) {
      this.accessToken = undefined;
      return undefined;
    }
    try {
      const response = await oauth.refreshTokenGrantRequest(
        this.as,
        this.client,
        this.clientAuth,
        refreshToken,
        this.options,
      );
      this.store(await oauth.processRefreshTokenResponse(this.as, this.client, response));
      return this.accessToken;
    } catch {
      // Expired or revoked: the user has to sign in again.
      this.forget();
      return undefined;
    }
  }

  /** Drops the tokens (e.g. after a 401) without leaving the app. */
  forget(): void {
    this.accessToken = undefined;
    this.expiresAt = 0;
    this.env.storage.removeItem(REFRESH_KEY);
  }

  /** Revokes the refresh token, then ends the Cognito session and returns to the UI. */
  async signOut(): Promise<void> {
    const refreshToken = this.env.storage.getItem(REFRESH_KEY);
    this.forget();
    if (refreshToken !== null) {
      try {
        await oauth.revocationRequest(
          this.as,
          this.client,
          this.clientAuth,
          refreshToken,
          this.options,
        );
      } catch {
        // Best effort: the managed-login session ends below either way.
      }
    }
    const url = new URL(this.as.end_session_endpoint ?? '');
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      logout_uri: `${this.env.origin}${SIGNED_OUT_PATH}`,
    }).toString();
    this.env.redirect(url.toString());
  }
}
