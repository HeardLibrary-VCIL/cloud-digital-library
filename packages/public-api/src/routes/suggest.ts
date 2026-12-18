import type { OpenAPIHono } from '@hono/zod-openapi';
import { MAX_SUGGESTIONS, suggestHeadings } from '@cdl/db';
import type { PublicEnv } from '../env.js';
import { CACHE_PUBLIC } from '../http.js';
import { CACHE_CONTROL_HEADER, problemResponses, publicRoute } from '../openapi.js';
import { SuggestQuery, Suggestions } from '../schemas.js';

/**
 * Suggestions while typing (S4 of the search layer, ADR 0053): anonymous like every Public API
 * route, cached at the edge like search (60 s, keyed on the query string) and under the same
 * stage throttle. Only headings of public works are answered, each checked against the current
 * documents (`suggestHeadings`).
 */
export function registerSuggestRoutes(app: OpenAPIHono<PublicEnv>): void {
  app.openapi(
    publicRoute({
      method: 'get',
      path: '/suggest',
      tags: ['Search'],
      summary: 'Suggest headings of public works while a search is typed',
      description:
        `Up to ${String(MAX_SUGGESTIONS)} collections, subjects, names, genres and titles of ` +
        'published, public works whose words start with the words of `q`: headings that begin ' +
        'with `q` first, then collections, subjects and names, genres, titles, then by works. ' +
        'Choosing a subject, name, genre or collection filters a search by it (`value` as ' +
        '`f.*`); a title opens its work (`workId`) or searches for it. Suggestions are read ' +
        'from the public documents after changes, so they can trail edits by a minute; a ' +
        'heading whose works are no longer public is never suggested.',
      request: { query: SuggestQuery },
      responses: {
        200: {
          description: 'The suggestions, best first (none for fewer than two letters or digits)',
          headers: CACHE_CONTROL_HEADER,
          content: { 'application/json': { schema: Suggestions } },
        },
        ...problemResponses('validation'),
      },
    }),
    async (c) => {
      const { q } = c.req.valid('query');
      const items = await suggestHeadings(c.get('db'), q);
      return c.json({ items }, 200, { 'Cache-Control': CACHE_PUBLIC });
    },
  );
}
