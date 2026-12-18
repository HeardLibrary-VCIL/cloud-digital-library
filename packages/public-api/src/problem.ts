import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { NO_STORE } from './http.js';

/**
 * RFC 9457 problem details for the Public API, with the same `urn:cdl:problem:<kind>` types
 * as the Admin API (ADR 0019) for the kinds an anonymous reader can meet.
 */

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export const PROBLEMS = {
  'bad-request': { status: 400, title: 'The request is malformed' },
  validation: { status: 400, title: 'The request failed validation' },
  'not-found': { status: 404, title: 'Not found' },
  'database-resuming': { status: 503, title: 'The database is resuming; retry shortly' },
  'search-unavailable': {
    status: 503,
    title: 'Content matching for this search is unavailable; retry shortly',
  },
  internal: { status: 500, title: 'Internal server error' },
} as const satisfies Record<string, { status: ContentfulStatusCode; title: string }>;

export type ProblemKind = keyof typeof PROBLEMS;

/** One validation issue; `pointer` is an RFC 6901 JSON Pointer into the named request part. */
export interface ValidationIssue {
  readonly in: 'path' | 'query';
  readonly pointer: string;
  readonly message: string;
}

export function problemType(kind: ProblemKind): string {
  return `urn:cdl:problem:${kind}`;
}

/**
 * Sends a problem response. Client errors are cacheable like the reads that caused them (the
 * same URL gives the same answer); server errors are never cached.
 */
export function problem(
  c: Context,
  kind: ProblemKind,
  detail?: string,
  options: {
    readonly errors?: readonly ValidationIssue[];
    readonly headers?: Record<string, string>;
    readonly cacheControl?: string;
  } = {},
): Response {
  const { status, title } = PROBLEMS[kind];
  const body = {
    type: problemType(kind),
    title,
    status,
    ...(detail !== undefined ? { detail } : {}),
    instance: new URL(c.req.url).pathname,
    ...(options.errors !== undefined ? { errors: options.errors } : {}),
  };
  return c.body(JSON.stringify(body), status, {
    'Content-Type': PROBLEM_CONTENT_TYPE,
    'Cache-Control': status >= 500 ? NO_STORE : (options.cacheControl ?? NO_STORE),
    ...options.headers,
  });
}

/** `['f.year']` → `/f.year` (RFC 6901 escaping). */
export function jsonPointer(path: readonly PropertyKey[]): string {
  return path.map((key) => `/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}
