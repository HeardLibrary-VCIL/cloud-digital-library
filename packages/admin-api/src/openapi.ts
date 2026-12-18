import { createRoute, type RouteConfig } from '@hono/zod-openapi';
import { requireRole, type Role } from './auth.js';
import { PROBLEM_CONTENT_TYPE, PROBLEMS, type ProblemKind } from './problem.js';
import { Problem } from './schemas.js';

/** Base path of every Admin API route, behind CloudFront and on the HTTP API alike. */
export const ADMIN_BASE_PATH = '/api/admin/v1';

/** Name of the bearer-token security scheme in the OpenAPI document. */
export const SECURITY_SCHEME = 'cognito';

/** OpenAPI extension naming the minimum Cognito group of an operation (`null`: any user). */
export const ROLE_EXTENSION = 'x-cdl-minimum-role';

type ErrorResponses = Record<
  number,
  { description: string; content: Record<string, { schema: typeof Problem }> }
>;

/** Problem responses for the given kinds, plus the 401/403/500 every route can return. */
export function problemResponses(...kinds: ProblemKind[]): ErrorResponses {
  const responses: ErrorResponses = {};
  for (const kind of [
    'unauthorized',
    'forbidden',
    ...kinds,
    'database-resuming',
    'internal',
  ] as const) {
    const { status, title } = PROBLEMS[kind];
    const existing = responses[status];
    responses[status] = {
      description: existing ? `${existing.description}; ${title}` : title,
      content: { [PROBLEM_CONTENT_TYPE]: { schema: Problem } },
    };
  }
  return responses;
}

/**
 * An authorized route: the role check runs as route middleware (before validation), and the
 * minimum role is recorded in the operation so the document and the code cannot disagree.
 */
export function adminRoute<const R extends Omit<RouteConfig, 'middleware' | 'security'>>(
  role: Role | null,
  route: R,
) {
  return createRoute({
    ...route,
    security: [{ [SECURITY_SCHEME]: [] }],
    [ROLE_EXTENSION]: role,
    middleware: [requireRole(role)] as const,
  });
}
