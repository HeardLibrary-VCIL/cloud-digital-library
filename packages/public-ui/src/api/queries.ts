import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { createContext, useContext } from 'react';
import {
  ApiError,
  isWaking,
  unwrap,
  type FacetValuePage,
  type ListedFacet,
  type PublicClient,
  type PublicCollection,
  type SearchResults,
  type SearchSort,
  type Suggestion,
  type TypeGroup,
} from './client.js';
import type { paths } from './schema.js';

/**
 * TanStack Query hooks over the Public API, shared by every screen. Answers are cached per key;
 * a 503 (the database resuming) is retried after its `Retry-After` while the screen shows the
 * "waking up" state (`QueryState`), and other 4xx answers are not retried.
 */

export const ApiContext = createContext<PublicClient | undefined>(undefined);

export function useApi(): PublicClient {
  const client = useContext(ApiContext);
  if (client === undefined) throw new Error('useApi outside <ApiContext>');
  return client;
}

/**
 * Facet filters, as `GET /search` takes them (`f.*`); several values in one facet are ANDed,
 * except types, which are ORed (audio or video).
 */
export interface SearchFilters {
  readonly subject?: readonly string[] | undefined;
  /** Geographic subjects (S3). */
  readonly place?: readonly string[] | undefined;
  readonly name?: readonly string[] | undefined;
  readonly genre?: readonly string[] | undefined;
  /** ISO 639-2/B codes, e.g. `eng`. */
  readonly language?: readonly string[] | undefined;
  /** Collection ids. */
  readonly collection?: readonly string[] | undefined;
  /** Types of resource (S3): any of them. */
  readonly type?: readonly TypeGroup[] | undefined;
  /** A year or range such as `1890-1899`. */
  readonly year?: string | undefined;
}

export interface SearchParams {
  /** Keywords in web search syntax; omit to browse. */
  readonly q?: string | undefined;
  readonly filters?: SearchFilters | undefined;
  readonly sort?: SearchSort | undefined;
  /** Page size, 1-100 (API default 20). */
  readonly limit?: number | undefined;
  /** Values per term facet, 1-100 (API default 20). */
  readonly facetLimit?: number | undefined;
  /**
   * `false`: the API counts only the total and sends every facet empty, which is faster over many
   * matches (later pages). An API without the parameter ignores it.
   */
  readonly facets?: boolean | undefined;
  readonly cursor?: string | undefined;
}

export const keys = {
  search: (params: SearchParams) => ['search', params] as const,
  suggest: (q: string) => ['suggest', q] as const,
  facetValues: (params: FacetValuesParams) => ['search', 'facets', params] as const,
  work: (id: string) => ['works', id] as const,
  manifest: (id: string) => ['manifests', id] as const,
  collections: ['collections'] as const,
  collection: (id: string) => ['collections', id] as const,
};

/** 503s are retried for about three minutes; other API errors (4xx, 500) not at all. */
const MAX_WAKING_RETRIES = 12;

export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (isWaking(error)) return failureCount < MAX_WAKING_RETRIES;
  if (error instanceof ApiError) return false;
  // Network failures (TypeError): a few quick retries.
  return failureCount < 3;
}

export function retryDelay(attempt: number, error: unknown): number {
  if (isWaking(error) && error.retryAfter !== undefined) return error.retryAfter * 1000;
  return Math.min(1000 * 2 ** attempt, 8000);
}

const nonEmpty = (values: readonly string[] | undefined) =>
  values !== undefined && values.length > 0 ? [...values] : undefined;

export type SearchQuery = NonNullable<paths['/search']['get']['parameters']['query']>;

/** The `f.*` parameters of `filters`, leaving out what is unset. */
function filterQuery(f: SearchFilters) {
  return {
    'f.subject': nonEmpty(f.subject),
    'f.place': nonEmpty(f.place),
    'f.name': nonEmpty(f.name),
    'f.genre': nonEmpty(f.genre),
    'f.language': nonEmpty(f.language),
    'f.collection': nonEmpty(f.collection),
    'f.type': f.type !== undefined && f.type.length > 0 ? [...f.type] : undefined,
    'f.year': f.year === '' ? undefined : f.year,
  };
}

/** `query` without its unset parameters. */
const defined = <T extends object>(query: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

/** `GET /search` query parameters for `params`, leaving out what is unset. */
export function searchQuery(params: SearchParams): SearchQuery {
  const query = {
    q: params.q?.trim() === '' ? undefined : params.q?.trim(),
    ...filterQuery(params.filters ?? {}),
    sort: params.sort,
    limit: params.limit,
    facetLimit: params.facetLimit,
    facets: params.facets === false ? ('false' as const) : undefined,
    cursor: params.cursor,
  };
  return defined(query);
}

/** A facet's values for a search: what the "more" dialog lists (S3). */
export interface FacetValuesParams {
  readonly facet: ListedFacet;
  readonly q?: string | undefined;
  readonly filters?: SearchFilters | undefined;
  /** Only values with words beginning with these (the dialog's filter box). */
  readonly prefix?: string | undefined;
  readonly sort: 'count' | 'alpha';
}

/** Values per page of the dialog (the API's default). */
export const FACET_VALUES_PAGE = 50;

export async function fetchFacetValues(
  api: PublicClient,
  params: FacetValuesParams,
  offset: number,
): Promise<FacetValuePage> {
  const prefix = params.prefix?.trim();
  const query = defined({
    q: params.q?.trim() === '' ? undefined : params.q?.trim(),
    ...filterQuery(params.filters ?? {}),
    prefix: prefix === '' ? undefined : prefix,
    sort: params.sort,
    offset: offset > 0 ? offset : undefined,
    limit: FACET_VALUES_PAGE,
  });
  return unwrap(
    await api.GET('/search/facets/{facet}', {
      params: { path: { facet: params.facet }, query },
    }),
  );
}

/** Pages of a facet's values, for the "more" dialog ("Show more" loads the next). */
export function useFacetValues(params: FacetValuesParams, options: { enabled?: boolean } = {}) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: keys.facetValues(params),
    queryFn: ({ pageParam }) => fetchFacetValues(api, params, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last: FacetValuePage) => last.nextOffset ?? undefined,
    placeholderData: keepPreviousData,
    enabled: options.enabled ?? true,
  });
}

export async function fetchSearch(api: PublicClient, params: SearchParams): Promise<SearchResults> {
  return unwrap(await api.GET('/search', { params: { query: searchQuery(params) } }));
}

/** One page of search results with facet counts over every match. */
export function useSearch(params: SearchParams, options: { enabled?: boolean } = {}) {
  const api = useApi();
  return useQuery({
    queryKey: keys.search(params),
    queryFn: () => fetchSearch(api, params),
    placeholderData: keepPreviousData,
    enabled: options.enabled ?? true,
  });
}

/** How long suggestions for one text are reused (the API caches them as long). */
const SUGGESTIONS_STALE_MS = 60_000;

/**
 * Headings of public works for what is being typed (`GET /suggest`), best first. They only help
 * while typing: an error (an API without the route, the database waking) shows none, untried.
 * Without an API (a search box outside the app) there are none either.
 */
export function useSuggestions(q: string, options: { enabled?: boolean } = {}) {
  const api = useContext(ApiContext);
  return useQuery({
    queryKey: keys.suggest(q),
    queryFn: async (): Promise<Suggestion[]> => {
      if (api === undefined) return [];
      return unwrap(await api.GET('/suggest', { params: { query: { q } } })).items;
    },
    enabled: (options.enabled ?? true) && api !== undefined && q.trim() !== '',
    placeholderData: keepPreviousData,
    staleTime: SUGGESTIONS_STALE_MS,
    retry: false,
  });
}

/** A public work with its MODS record (for citations and the record view). */
export function useWork(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.work(id),
    queryFn: async () => unwrap(await api.GET('/works/{id}', { params: { path: { id } } })),
  });
}

/** A public work's IIIF Presentation 3.0 manifest: labelled metadata, rights, canvases. */
export function useManifest(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.manifest(id),
    queryFn: async () =>
      unwrap(await api.GET('/iiif/manifests/{id}', { params: { path: { id } } })),
  });
}

/** Every published collection (the API pages them; a library has a handful). */
export function useCollections() {
  const api = useApi();
  return useQuery({
    queryKey: keys.collections,
    queryFn: async () => {
      const all: PublicCollection[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const data = unwrap(
          await api.GET('/collections', {
            params: { query: { limit: 100, ...(cursor !== undefined ? { cursor } : {}) } },
          }),
        );
        all.push(...data.items);
        if (data.nextCursor === null) break;
        cursor = data.nextCursor;
      }
      return all;
    },
    staleTime: 5 * 60_000,
  });
}

export function useCollection(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.collection(id),
    queryFn: async (): Promise<PublicCollection> =>
      unwrap(await api.GET('/collections/{id}', { params: { path: { id } } })),
  });
}
