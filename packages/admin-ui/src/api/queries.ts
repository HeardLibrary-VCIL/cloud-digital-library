import {
  keepPreviousData,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { createContext, useContext } from 'react';
import {
  ApiError,
  unwrap,
  type AdminClient,
  type CodedTermScheme,
  type CollectionCreate,
  type CollectionPatch,
  type FileSetPage,
  type FileSetRole,
  type ModsRecord,
  type Visibility,
  type WorkBehavior,
  type WorkPatch,
  type WorkType,
} from './client.js';

/**
 * TanStack Query hooks over the Admin API. Reads are cached per key; writes send `If-Match`
 * with the ETag the screen read, and refresh the affected keys afterwards.
 */

export const ApiContext = createContext<AdminClient | undefined>(undefined);

export function useApi(): AdminClient {
  const client = useContext(ApiContext);
  if (client === undefined) throw new Error('useApi outside <ApiContext>');
  return client;
}

export const keys = {
  me: ['me'] as const,
  profile: ['profile'] as const,
  codedTerms: (scheme: CodedTermScheme) => ['coded-terms', scheme] as const,
  works: ['works'] as const,
  workLists: ['works', 'list'] as const,
  workList: (filters: WorkListFilters) => ['works', 'list', filters] as const,
  work: (id: string) => ['works', id] as const,
  fileSets: (id: string) => ['works', id, 'file-sets'] as const,
  pages: (id: string, fileSetId: string) => ['works', id, 'file-sets', fileSetId, 'pages'] as const,
  pageText: (id: string, fileSetId: string, seq: number) =>
    ['works', id, 'file-sets', fileSetId, 'pages', seq, 'text'] as const,
  workCollections: (id: string) => ['works', id, 'collections'] as const,
  revisions: (id: string) => ['works', id, 'revisions'] as const,
  collections: ['collections'] as const,
  collectionLists: ['collections', 'list'] as const,
  collectionList: (cursor: string | undefined) => ['collections', 'list', cursor] as const,
  allCollections: ['collections', 'all'] as const,
  collection: (id: string) => ['collections', id] as const,
};

/** Never retry what retrying cannot fix (4xx); retry 503 (Aurora resuming) and network errors. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status !== 503) return false;
  return failureCount < 3;
}

export function retryDelay(attempt: number, error: unknown): number {
  // Aurora takes about 15 s to resume (the API sends Retry-After: 15).
  if (error instanceof ApiError && error.status === 503) return 15_000;
  return Math.min(1000 * 2 ** attempt, 8000);
}

export function useMe() {
  const api = useApi();
  return useQuery({
    queryKey: keys.me,
    queryFn: async () => unwrap(await api.GET('/me')).data,
    staleTime: 5 * 60_000,
  });
}

export function useProfile() {
  const api = useApi();
  return useQuery({
    queryKey: keys.profile,
    queryFn: async () => unwrap(await api.GET('/profile')).data as JsonSchema,
    staleTime: Infinity,
  });
}

export function useCodedTerms(scheme: CodedTermScheme, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.codedTerms(scheme),
    queryFn: async () =>
      unwrap(await api.GET('/coded-terms/{scheme}', { params: { path: { scheme } } })).data.items,
    staleTime: Infinity,
    enabled,
  });
}

/** Facet filters of the works list, as `GET /works` takes them (`f.*`). */
export interface WorkFacetFilters {
  /** Members of every one of these collections (ids). */
  readonly collection?: readonly string[] | undefined;
  /** Works with every one of these genres. */
  readonly genre?: readonly string[] | undefined;
  readonly visibility?: Visibility | undefined;
  readonly published?: boolean | undefined;
  /** A decade such as `1890-1899`. */
  readonly year?: string | undefined;
}

export interface WorkListFilters extends WorkFacetFilters {
  readonly q?: string | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number;
  /** Ask for the total and the facet counts too. */
  readonly facets?: boolean;
}

export function useWorkList(filters: WorkListFilters, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.workList(filters),
    queryFn: async () =>
      unwrap(
        await api.GET('/works', {
          params: {
            query: {
              limit: filters.limit ?? 25,
              ...(filters.q ? { q: filters.q } : {}),
              ...(filters.collection?.length ? { 'f.collection': [...filters.collection] } : {}),
              ...(filters.genre?.length ? { 'f.genre': [...filters.genre] } : {}),
              ...(filters.visibility ? { 'f.visibility': filters.visibility } : {}),
              ...(filters.published !== undefined
                ? { 'f.published': filters.published ? ('true' as const) : ('false' as const) }
                : {}),
              ...(filters.year ? { 'f.year': filters.year } : {}),
              ...(filters.facets ? { facets: 'true' as const } : {}),
              ...(filters.cursor ? { cursor: filters.cursor } : {}),
            },
          },
        }),
      ).data,
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useWork(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.work(id),
    queryFn: async () => {
      const { data, etag } = unwrap(await api.GET('/works/{id}', { params: { path: { id } } }));
      return { work: data, etag: etag ?? `"${String(data.version)}"` };
    },
  });
}

export function useFileSets(workId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.fileSets(workId),
    queryFn: async () =>
      unwrap(await api.GET('/works/{id}/file-sets', { params: { path: { id: workId } } })).data
        .items,
  });
}

/**
 * Every page of the work's PDF file sets `fileSetIds`, in order (a few requests of 500 pages
 * each per PDF): the pages by file set, and whether any request is pending or failed.
 */
export function usePdfPages(workId: string, fileSetIds: readonly string[]) {
  const api = useApi();
  return useQueries({
    queries: fileSetIds.map((fileSetId) => ({
      queryKey: keys.pages(workId, fileSetId),
      queryFn: async () => {
        const pages: FileSetPage[] = [];
        let cursor: string | undefined;
        do {
          const page = unwrap(
            await api.GET('/works/{id}/file-sets/{fileSetId}/pages', {
              params: {
                path: { id: workId, fileSetId },
                query: cursor !== undefined ? { cursor } : {},
              },
            }),
          ).data;
          pages.push(...page.items);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        return pages;
      },
    })),
    combine: (results) => ({
      pages: new Map(fileSetIds.map((id, at) => [id, results[at]?.data ?? []])),
      isPending: results.some((result) => result.isPending),
      error: results.find((result) => result.isError)?.error ?? null,
      refetch: () => {
        for (const result of results) void result.refetch();
      },
    }),
  });
}

/** The text of page `seq` of a PDF file set (S16e); asked for only when the page has text. */
export function usePageText(workId: string, fileSetId: string, seq: number, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: keys.pageText(workId, fileSetId, seq),
    enabled,
    queryFn: async () =>
      unwrap(
        await api.GET('/works/{id}/file-sets/{fileSetId}/pages/{seq}/text', {
          params: { path: { id: workId, fileSetId, seq } },
        }),
      ).data,
  });
}

export function useWorkCollections(workId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.workCollections(workId),
    queryFn: async () =>
      unwrap(await api.GET('/works/{id}/collections', { params: { path: { id: workId } } })).data
        .items,
  });
}

export function useRevisions(workId: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.revisions(workId),
    queryFn: async () =>
      unwrap(
        await api.GET('/works/{id}/revisions', {
          params: { path: { id: workId }, query: { limit: 100 } },
        }),
      ).data,
  });
}

export function useCollectionList(cursor: string | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: keys.collectionList(cursor),
    queryFn: async () =>
      unwrap(
        await api.GET('/collections', {
          params: { query: { limit: 25, ...(cursor ? { cursor } : {}) } },
        }),
      ).data,
    placeholderData: keepPreviousData,
  });
}

/** Every collection (for pickers); pages through the list. */
export function useAllCollections(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.allCollections,
    queryFn: async () => {
      const all = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const { data } = unwrap(
          await api.GET('/collections', {
            params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
          }),
        );
        all.push(...data.items);
        if (data.nextCursor === null) break;
        cursor = data.nextCursor;
      }
      return all;
    },
    enabled,
  });
}

export function useCollection(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: keys.collection(id),
    queryFn: async () => {
      const { data, etag } = unwrap(
        await api.GET('/collections/{id}', { params: { path: { id } } }),
      );
      return { collection: data, etag: etag ?? `"${String(data.version)}"` };
    },
  });
}

// --- writes ---

export interface NewWorkInput {
  readonly accessionNumber: string;
  readonly mods: ModsRecord;
  readonly workType?: WorkType;
  readonly behavior?: WorkBehavior | null;
  readonly visibility?: Visibility;
}

export function useCreateWork() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: NewWorkInput) =>
      unwrap(await api.POST('/works', { body: input })).data,
    onSuccess: () => invalidate(queryClient, keys.works),
  });
}

export function useUpdateWork(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ patch, etag }: { patch: WorkPatch; etag: string }) =>
      unwrap(
        await api.PATCH('/works/{id}', {
          params: { path: { id }, header: { 'if-match': etag } },
          body: patch,
        }),
      ),
    onSuccess: ({ data, etag }) => {
      queryClient.setQueryData(keys.work(id), {
        work: data,
        etag: etag ?? `"${String(data.version)}"`,
      });
      void invalidate(queryClient, keys.workLists);
      void invalidate(queryClient, keys.revisions(id));
    },
  });
}

export function useDeleteWork(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (etag: string) =>
      unwrap(
        await api.DELETE('/works/{id}', {
          params: { path: { id }, header: { 'if-match': etag } },
        }),
      ),
    // Only the lists: refetching the deleted work (still on screen until the page navigates
    // away) would just answer 404. Its cache entry expires on its own.
    onSuccess: () => invalidate(queryClient, keys.workLists),
  });
}

export function useReorderFileSets(workId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { role: FileSetRole; fileSetIds: string[]; etag: string }) =>
      unwrap(
        await api.PUT('/works/{id}/file-sets/order', {
          params: { path: { id: workId }, header: { 'if-match': input.etag } },
          body: { role: input.role, fileSetIds: input.fileSetIds },
        }),
      ),
    onSuccess: ({ data }) => {
      queryClient.setQueryData(keys.fileSets(workId), data.items);
      // The order is part of the work: its version (ETag) and history moved on.
      void invalidate(queryClient, keys.work(workId));
    },
  });
}

export function useCreateCollection() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: CollectionCreate) =>
      unwrap(await api.POST('/collections', { body: input })).data,
    onSuccess: () => invalidate(queryClient, keys.collections),
  });
}

export function useUpdateCollection(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ patch, etag }: { patch: CollectionPatch; etag: string }) =>
      unwrap(
        await api.PATCH('/collections/{id}', {
          params: { path: { id }, header: { 'if-match': etag } },
          body: patch,
        }),
      ),
    onSuccess: ({ data, etag }) => {
      queryClient.setQueryData(keys.collection(id), {
        collection: data,
        etag: etag ?? `"${String(data.version)}"`,
      });
      void invalidate(queryClient, keys.collections);
    },
  });
}

export function useDeleteCollection(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (etag: string) =>
      unwrap(
        await api.DELETE('/collections/{id}', {
          params: { path: { id }, header: { 'if-match': etag } },
        }),
      ),
    // As for works: lists only, never the deleted collection itself.
    onSuccess: () =>
      Promise.all([
        invalidate(queryClient, keys.collectionLists),
        invalidate(queryClient, keys.allCollections),
        invalidate(queryClient, keys.workLists),
      ]).then(() => undefined),
  });
}

/** Adds (`member: true`) or removes a work from a collection. */
export function useMembership() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { collectionId: string; workId: string; member: boolean }) => {
      const params = { path: { id: input.collectionId, workId: input.workId } };
      return input.member
        ? unwrap(await api.PUT('/collections/{id}/works/{workId}', { params, body: {} }))
        : unwrap(await api.DELETE('/collections/{id}/works/{workId}', { params }));
    },
    onSuccess: (_result, input) => {
      void invalidate(queryClient, keys.workCollections(input.workId));
      void invalidate(queryClient, keys.workLists);
      // The list's member counts and thumbnails.
      void invalidate(queryClient, keys.collectionLists);
    },
  });
}

function invalidate(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  return queryClient.invalidateQueries({ queryKey });
}

/** The subset of JSON Schema the MODS profile uses (see `profile/form-model.ts`). */
export interface JsonSchema {
  readonly type?: 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean';
  readonly title?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly enum?: readonly string[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly [key: string]: unknown;
}
