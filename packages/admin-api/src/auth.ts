import type { MiddlewareHandler } from 'hono';
import type { AdminEnv } from './env.js';
import { problem } from './problem.js';

/**
 * Handler-level authorization (ADR 0005, ADR 0019). The HTTP API's JWT authorizer has already
 * verified the Cognito access token's signature, issuer, audience and expiry before the Lambda
 * runs; this code reads the verified claims from the event, refuses anything that is not an
 * access token, and checks the caller's groups against the route's minimum role.
 */

/** Cognito groups, lowest to highest: each role can do everything the ones before it can. */
export const ROLES = ['viewer', 'editor', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface Principal {
  /** Cognito `sub`: the user's immutable id. */
  readonly sub: string;
  /** Cognito username, recorded in audit columns and revisions. */
  readonly username: string;
  /** Every group in the token, including ones that grant no role. */
  readonly groups: readonly string[];
  /** The highest role the groups grant, or `null` for none. */
  readonly role: Role | null;
}

export type Claims = Readonly<Record<string, unknown>>;

/**
 * Groups from the `cognito:groups` claim. HTTP API payload v2 flattens array claims into a
 * string such as `[admin editor]`; tests and other front doors may pass a real array.
 */
export function parseGroups(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === 'string');
  if (typeof value !== 'string') return [];
  const trimmed = value.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(/[\s,]+/)
      .map((g) => g.replace(/^"|"$/g, ''))
      .filter((g) => g !== '');
  }
  return trimmed === '' ? [] : trimmed.split(/[\s,]+/);
}

export function highestRole(groups: readonly string[]): Role | null {
  for (const role of [...ROLES].reverse()) if (groups.includes(role)) return role;
  return null;
}

export function hasRole(principal: Principal, minimum: Role): boolean {
  return principal.role !== null && ROLES.indexOf(principal.role) >= ROLES.indexOf(minimum);
}

/** The caller, if the claims are those of a Cognito access token; `undefined` otherwise. */
export function principalFromClaims(claims: Claims | undefined): Principal | undefined {
  if (claims === undefined) return undefined;
  const { sub, username, token_use: tokenUse } = claims;
  if (tokenUse !== 'access' || typeof sub !== 'string' || typeof username !== 'string') {
    return undefined;
  }
  const groups = parseGroups(claims['cognito:groups']);
  return { sub, username, groups, role: highestRole(groups) };
}

/**
 * Route middleware: 401 without a verified access token, 403 unless the caller's role is at
 * least `minimum` (`null`: any authenticated user). Runs before request validation, so callers
 * without access learn nothing about the request shape.
 */
export function requireRole(minimum: Role | null): MiddlewareHandler<AdminEnv> {
  return async (c, next) => {
    const claims = c.env.event?.requestContext?.authorizer?.jwt?.claims;
    const principal = principalFromClaims(claims);
    if (principal === undefined) {
      return problem(c, 'unauthorized', 'Send a Cognito access token as a Bearer token.');
    }
    if (minimum !== null && !hasRole(principal, minimum)) {
      return problem(c, 'forbidden', `This needs the ${minimum} role or higher.`);
    }
    c.set('principal', principal);
    await next();
    return undefined;
  };
}
