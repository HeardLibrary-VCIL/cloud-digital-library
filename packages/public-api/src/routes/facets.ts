import type { OpenAPIHono } from '@hono/zod-openapi';
import type { PublicEnv } from '../env.js';
import { CACHE_PUBLIC } from '../http.js';
import { CACHE_CONTROL_HEADER, problemResponses, publicRoute } from '../openapi.js';
import { FacetParam, FacetValuePage, FacetValuesQuery } from '../schemas.js';
import { filtersOf } from './search.js';

/**
 * Every value of a facet over a search's matches (S3 of the search layer, ADR 0054): what the
 * site's "more" dialog lists past the top values `GET /search` counts, A to Z or by count, with
 * a filter box.
 */
export function registerFacetRoutes(app: OpenAPIHono<PublicEnv>): void {
  app.openapi(
    publicRoute({
      method: 'get',
      path: '/search/facets/{facet}',
      tags: ['Search'],
      summary: 'Every value of a facet for a search',
      description:
        'The values of one facet over the works `GET /search` counts for the same `q` and ' +
        'filters (the keyword matches, never image or meaning matches), with their counts, ' +
        'optionally only those with words beginning as `prefix`, by count or A to Z, a page at ' +
        'a time. A value already chosen is among them (every match has it).',
      request: { params: FacetParam, query: FacetValuesQuery },
      responses: {
        200: {
          description: 'One page of the facet’s values',
          headers: { ...CACHE_CONTROL_HEADER },
          content: { 'application/json': { schema: FacetValuePage } },
        },
        ...problemResponses('validation'),
      },
    }),
    async (c) => {
      const { facet } = c.req.valid('param');
      const query = c.req.valid('query');
      const result = await c.get('search').facetValues({
        facet,
        q: query.q?.trim() ?? '',
        filters: filtersOf(query),
        prefix: query.prefix,
        sort: query.sort,
        offset: query.offset,
        limit: query.limit,
      });
      return c.json(
        { facet, values: result.values, total: result.total, nextOffset: result.next },
        200,
        { 'Cache-Control': CACHE_PUBLIC },
      );
    },
  );
}
