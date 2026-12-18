import { createRoute, type RouteConfig } from '@hono/zod-openapi';
import { PROBLEM_CONTENT_TYPE, PROBLEMS, type ProblemKind } from './problem.js';
import { Problem } from './schemas.js';

/** Base path of every Public API route, behind CloudFront and on the HTTP API alike. */
export const PUBLIC_BASE_PATH = '/api/v1';

type ErrorResponses = Record<
  number,
  { description: string; content: Record<string, { schema: typeof Problem }> }
>;

/** Problem responses for the given kinds, plus the 500 and 503 every route can return. */
export function problemResponses(...kinds: ProblemKind[]): ErrorResponses {
  const responses: ErrorResponses = {};
  for (const kind of [...kinds, 'database-resuming', 'internal'] as const) {
    const { status, title } = PROBLEMS[kind];
    const existing = responses[status];
    responses[status] = {
      description: existing ? `${existing.description}; ${title}` : title,
      content: { [PROBLEM_CONTENT_TYPE]: { schema: Problem } },
    };
  }
  return responses;
}

export const CACHE_CONTROL_HEADER = {
  'Cache-Control': {
    description: 'How long CloudFront and browsers may reuse the response',
    schema: { type: 'string' as const, example: 'public, max-age=60' },
  },
};

/** An anonymous route: no security requirement. */
export function publicRoute<const R extends Omit<RouteConfig, 'security'>>(route: R) {
  return createRoute({ ...route, security: [] });
}
