import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/**
 * RFC 9457 problem details, the body of every error response (build plan §6.6). `type` is a
 * stable URN per kind of problem so clients can branch on it; `title` is its fixed summary and
 * `detail` explains this occurrence.
 */

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export const PROBLEMS = {
  'bad-request': { status: 400, title: 'The request is malformed' },
  validation: { status: 400, title: 'The request failed validation' },
  unauthorized: { status: 401, title: 'Authentication is required' },
  forbidden: { status: 403, title: 'Your groups do not allow this' },
  'not-found': { status: 404, title: 'Not found' },
  conflict: { status: 409, title: 'The request conflicts with existing data' },
  'invalid-state': { status: 409, title: 'The resource is not in a state that allows this' },
  'precondition-failed': { status: 412, title: 'The resource has changed (stale If-Match)' },
  'payload-too-large': { status: 413, title: 'The request body is too large' },
  'invalid-reference': {
    status: 422,
    title: 'The request refers to something that does not exist',
  },
  'precondition-required': { status: 428, title: 'If-Match is required' },
  'database-resuming': { status: 503, title: 'The database is resuming; retry shortly' },
  internal: { status: 500, title: 'Internal server error' },
} as const satisfies Record<string, { status: ContentfulStatusCode; title: string }>;

export type ProblemKind = keyof typeof PROBLEMS;

/** One validation issue; `pointer` is an RFC 6901 JSON Pointer into the named request part. */
export interface ValidationIssue {
  readonly in: 'body' | 'path' | 'query' | 'header';
  readonly pointer: string;
  readonly message: string;
}

export interface Problem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly instance?: string;
  readonly errors?: readonly ValidationIssue[];
}

export function problemType(kind: ProblemKind): string {
  return `urn:cdl:problem:${kind}`;
}

export function problemBody(
  kind: ProblemKind,
  detail?: string,
  extra: { readonly instance?: string; readonly errors?: readonly ValidationIssue[] } = {},
): Problem {
  const { status, title } = PROBLEMS[kind];
  return {
    type: problemType(kind),
    title,
    status,
    ...(detail !== undefined ? { detail } : {}),
    ...extra,
  };
}

/** Sends a problem response; `headers` adds e.g. `Retry-After` or the current `ETag`. */
export function problem(
  c: Context,
  kind: ProblemKind,
  detail?: string,
  options: {
    readonly errors?: readonly ValidationIssue[];
    readonly headers?: Record<string, string>;
  } = {},
): Response {
  const body = problemBody(kind, detail, {
    instance: new URL(c.req.url).pathname,
    ...(options.errors !== undefined ? { errors: options.errors } : {}),
  });
  return c.body(JSON.stringify(body), PROBLEMS[kind].status, {
    'Content-Type': PROBLEM_CONTENT_TYPE,
    ...options.headers,
  });
}

/** `['mods', 'titleInfo', 0]` → `/mods/titleInfo/0` (RFC 6901 escaping). */
export function jsonPointer(path: readonly PropertyKey[]): string {
  return path.map((key) => `/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}
