import { useQueries } from '@tanstack/react-query';
import { unwrap, type Work } from './client.js';
import { keys, useApi } from './queries.js';

/**
 * The full records of the works on a list page, for what `WorkSummary` does not carry yet
 * (the representative image, the years). Each is the same query as `useWork`, so opening a work
 * from the list reuses it. Rows render from the summary at once and fill in as these arrive.
 */
export function useWorkDetails(ids: readonly string[]): ReadonlyMap<string, Work> {
  const api = useApi();
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: keys.work(id),
      queryFn: async () => {
        const { data, etag } = unwrap(await api.GET('/works/{id}', { params: { path: { id } } }));
        return { work: data, etag: etag ?? `"${String(data.version)}"` };
      },
      staleTime: 60_000,
    })),
    combine: (results) =>
      new Map(
        results.flatMap((result) =>
          result.data ? [[result.data.work.id, result.data.work] as const] : [],
        ),
      ),
  });
}
