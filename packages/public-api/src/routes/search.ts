import type { OpenAPIHono, z } from '@hono/zod-openapi';
import {
  isPlainQuery,
  parseQuery,
  SEARCH_FACETS,
  type ContentSearchStatus,
  type SearchFacet,
  type SearchFilters,
  type SearchPosition,
  type SearchSort,
  type YearRange,
} from '@cdl/db';
import { HTTPException } from 'hono/http-exception';
import { performance } from 'node:perf_hooks';
import type { PublicEnv } from '../env.js';
import {
  CACHE_PUBLIC,
  CACHE_PUBLIC_SHORT,
  decodeCursor,
  encodeCursor,
  fingerprint,
} from '../http.js';
import { languageName } from '../iiif/metadata.js';
import { CACHE_CONTROL_HEADER, problemResponses, publicRoute } from '../openapi.js';
import {
  IMAGE_MATCH_FLOORS,
  TRANSCRIPT_MATCH_FLOORS,
  type SearchVectors,
} from '../query-vectors.js';
import { SearchQuery, SearchResults, YEAR_RANGE } from '../schemas.js';

type FilterQuery = Pick<z.infer<typeof SearchQuery>, `f.${SearchFacet}` | 'f.year'>;

/** Filters with values sorted and deduplicated, so equivalent URLs share cursors. */
export function filtersOf(query: FilterQuery): SearchFilters {
  const filters: Partial<Record<SearchFacet, string[]>> & { year?: YearRange } = {};
  for (const facet of SEARCH_FACETS) {
    const values = query[`f.${facet}`];
    if (values !== undefined && values.length > 0) filters[facet] = [...new Set(values)].sort();
  }
  const year = query['f.year'];
  if (year !== undefined) {
    const [, from = '0', to] = YEAR_RANGE.exec(year) ?? [];
    filters.year = { from: Number(from), to: Number(to ?? from) };
  }
  return filters;
}

/**
 * The position a cursor names and whether its search matched by query vectors (images and the
 * meaning of transcripts): a cursor continues the search it came from, so its pages keep one
 * ranking (ADR 0041).
 */
function cursorOf(
  cursor: string | undefined,
  scopes: { readonly keyword: string; readonly content: string },
): { readonly after: SearchPosition; readonly content: boolean } | undefined {
  const read = (scope: string, content: boolean) => {
    const after = decodeCursor(cursor, scope);
    return after === undefined ? undefined : { after, content };
  };
  try {
    return read(scopes.content, true);
  } catch {
    return read(scopes.keyword, false);
  }
}

const OFF: SearchVectors = { image: { status: 'off' }, transcript: { status: 'off' } };

/**
 * Whether a search's vectors can be used: `on` when the image vector is there and the transcript
 * vector too (or transcript matching is off); `unavailable` when either could not be had, so
 * the search is keyword only, of records and transcripts, rather than half of a fusion.
 */
function statusOf(vectors: SearchVectors): ContentSearchStatus {
  if (vectors.image.status === 'unavailable' || vectors.transcript.status === 'unavailable') {
    return 'unavailable';
  }
  return vectors.image.status === 'on' ? 'on' : 'off';
}

export function registerSearchRoutes(app: OpenAPIHono<PublicEnv>): void {
  app.openapi(
    publicRoute({
      method: 'get',
      path: '/search',
      tags: ['Search'],
      summary: 'Search public works, with facet counts',
      description:
        'Keyword search and faceted browsing over published, public works. With `q`, records ' +
        'and what is said in video and audio (machine transcripts) match by keyword: these ' +
        'are `total`, ranked first (`band: keyword`). With plain words (no quotes or ' +
        'operators), works whose images look like `q` or whose video or audio says it in other ' +
        'words follow them (`band: similar`, `similarTotal`, `contentSearch`, `match`, ' +
        '`match.moments`), not counted in `total` or the facets; records themselves are only ' +
        'matched by keyword. Facet counts cover every keyword match, not just the page. ' +
        '`Server-Timing` reports the time to embed the query and to search.',
      request: { query: SearchQuery },
      responses: {
        200: {
          description: 'One page of hits and the facets of all matches',
          headers: {
            ...CACHE_CONTROL_HEADER,
            'Server-Timing': {
              description:
                '`embed;dur=<milliseconds>, search;dur=<milliseconds>`; `search;dur=…` alone ' +
                'when the query was not embedded for content matching',
              schema: { type: 'string' },
            },
          },
          content: { 'application/json': { schema: SearchResults } },
        },
        ...problemResponses('validation', 'bad-request', 'search-unavailable'),
      },
    }),
    async (c) => {
      const query = c.req.valid('query');
      const q = query.q?.trim() ?? '';
      const filters = filtersOf(query);
      const sort: SearchSort = query.sort ?? (q !== '' ? 'relevance' : 'title');
      // Cursors of earlier searches belong to another ranking: the one fused list (ADR 0041),
      // and prefix matching of the last word (before whole words, ADR 0053).
      const scopes = {
        keyword: fingerprint({ q, filters, sort, words: 'whole' }),
        content: fingerprint({ q, filters, sort, content: 'bands', words: 'whole' }),
      };
      const cursor = cursorOf(query.cursor, scopes);

      const embedStart = performance.now();
      const vectors = c.get('vectors');
      let found = OFF;
      // Only plain words are matched by image and meaning too (ADR 0052): a phrase or an
      // operator is never embedded.
      const embeds =
        q !== '' &&
        vectors !== undefined &&
        cursor?.content !== false &&
        isPlainQuery(parseQuery(q));
      if (embeds) found = await vectors.vectorsFor(q, { patient: cursor?.content === true });
      const status = statusOf(found);
      if (cursor?.content === true && status !== 'on') {
        // Its page must rank by the same fusion; keyword results would repeat or skip works.
        if (status === 'off') {
          throw new HTTPException(400, {
            message: 'Content matching is off; start the search again without the cursor.',
          });
        }
        throw new HTTPException(503, {
          message: 'Content matching for this page is unavailable; retry, or search again.',
        });
      }
      const { image, transcript } = found;
      const embedElapsed = performance.now() - embedStart;

      const start = performance.now();
      const result = await c.get('search').search({
        q,
        filters,
        sort,
        limit: query.limit,
        facetLimit: query.facetLimit,
        facets: query.facets !== 'false',
        ...(cursor !== undefined ? { after: cursor.after } : {}),
        ...(status === 'on' && image.status === 'on'
          ? {
              image: {
                model: image.model,
                vector: image.vector,
                floor: IMAGE_MATCH_FLOORS[image.model],
              },
            }
          : {}),
        ...(status === 'on' && transcript.status === 'on'
          ? {
              transcript: {
                model: transcript.model,
                vector: transcript.vector,
                floor: TRANSCRIPT_MATCH_FLOORS[transcript.model],
              },
            }
          : {}),
      });
      const elapsed = performance.now() - start;
      const contentSearch: ContentSearchStatus =
        result.contentSearch === 'on' ? 'on' : status === 'unavailable' ? 'unavailable' : 'off';
      const scope = contentSearch === 'on' ? scopes.content : scopes.keyword;

      return c.json(
        {
          query: result.query,
          total: result.total,
          similarTotal: result.similarTotal,
          sort: result.sort,
          items: result.hits,
          facets: {
            ...result.facets,
            language: result.facets.language.map((facet) => ({
              ...facet,
              label: languageName(facet.value),
            })),
          },
          nextCursor: result.next ? encodeCursor(scope, result.next.key, result.next.id) : null,
          contentSearch,
        },
        200,
        {
          // Keyword-only answers while content matching is unavailable are kept briefly only.
          'Cache-Control': contentSearch === 'unavailable' ? CACHE_PUBLIC_SHORT : CACHE_PUBLIC,
          'Server-Timing': [
            ...(embeds ? [`embed;dur=${embedElapsed.toFixed(1)}`] : []),
            `search;dur=${elapsed.toFixed(1)}`,
          ].join(', '),
        },
      );
    },
  );
}
