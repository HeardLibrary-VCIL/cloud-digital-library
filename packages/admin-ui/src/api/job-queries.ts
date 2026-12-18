import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import {
  unwrap,
  type BatchApprove,
  type BatchStatus,
  type Export,
  type ExportFormat,
  type ExportSelection,
  type ImportRowStatus,
  type MetadataImport,
  type RowStatus,
} from './client.js';
import { useApi } from './queries.js';

/**
 * TanStack Query hooks for the asynchronous screens (slice S9): ingest batches (ADR 0023,
 * ADR 0025), metadata exports and CSV re-imports (ADR 0027). Screens poll a batch, export or
 * import while its job runs, and stop once it ends.
 */

export const jobKeys = {
  batches: ['batches'] as const,
  batchList: (cursor: string | undefined) => ['batches', 'list', cursor] as const,
  batch: (id: string) => ['batches', id] as const,
  batchRows: (id: string, status: RowStatus | undefined, cursor: string | undefined) =>
    ['batches', id, 'rows', status, cursor] as const,
  exports: ['exports'] as const,
  exportList: (cursor: string | undefined) => ['exports', 'list', cursor] as const,
  imports: ['metadata-imports'] as const,
  importList: (cursor: string | undefined) => ['metadata-imports', 'list', cursor] as const,
  import: (id: string) => ['metadata-imports', id] as const,
  importRows: (id: string, status: ImportRowStatus | undefined, cursor: string | undefined) =>
    ['metadata-imports', id, 'rows', status, cursor] as const,
};

/** How often a running job is polled. */
export const POLL_MS = 2_000;

/** Batch statuses in which something is still happening (validation or processing). */
export const BATCH_BUSY: readonly BatchStatus[] = ['validating', 'approved', 'running'];
const EXPORT_BUSY: readonly Export['status'][] = ['queued', 'running'];
export const IMPORT_BUSY: readonly MetadataImport['status'][] = ['validating', 'applying'];

function invalidate(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  return queryClient.invalidateQueries({ queryKey });
}

// --- batches ---

export function useBatchList(cursor: string | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.batchList(cursor),
    queryFn: async () =>
      unwrap(
        await api.GET('/batches', {
          params: { query: { limit: 25, ...(cursor ? { cursor } : {}) } },
        }),
      ).data,
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      query.state.data?.items.some((b) => BATCH_BUSY.includes(b.status)) ? POLL_MS * 2 : false,
  });
}

export function useBatch(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.batch(id),
    queryFn: async () => {
      const { data, etag } = unwrap(await api.GET('/batches/{id}', { params: { path: { id } } }));
      return { batch: data, etag: etag ?? `"${String(data.version)}"` };
    },
    refetchInterval: (query) =>
      query.state.data && BATCH_BUSY.includes(query.state.data.batch.status) ? POLL_MS : false,
  });
}

export function useBatchRows(
  id: string,
  options: { status?: RowStatus | undefined; cursor?: string | undefined; poll?: boolean },
) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.batchRows(id, options.status, options.cursor),
    queryFn: async () =>
      unwrap(
        await api.GET('/batches/{id}/rows', {
          params: {
            path: { id },
            query: {
              limit: 50,
              ...(options.status ? { status: options.status } : {}),
              ...(options.cursor ? { cursor: options.cursor } : {}),
            },
          },
        }),
      ).data,
    placeholderData: keepPreviousData,
    refetchInterval: options.poll === true ? POLL_MS * 2 : false,
  });
}

export function useCreateBatch() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (label: string | null) =>
      unwrap(
        await api.POST('/batches', {
          // A retried click returns the same batch instead of a second one.
          params: { header: { 'idempotency-key': crypto.randomUUID() } },
          body: { label },
        }),
      ).data,
    onSuccess: () => invalidate(queryClient, jobKeys.batches),
  });
}

export interface UploadFile {
  readonly path: string;
  readonly contentType: string;
  readonly size: number;
}

/** Presigned URLs for the sheet and/or up to 100 files; reopens a validated batch. */
export function useRequestUploads(batchId: string) {
  const api = useApi();
  return async (input: { sheetSize?: number; files?: readonly UploadFile[] }) =>
    unwrap(
      await api.POST('/batches/{id}/uploads', {
        params: { path: { id: batchId } },
        body: {
          ...(input.sheetSize !== undefined ? { sheet: { size: input.sheetSize } } : {}),
          ...(input.files !== undefined && input.files.length > 0
            ? { files: input.files.map((f) => ({ ...f })) }
            : {}),
        },
      }),
    ).data;
}

export function useValidateBatch(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(await api.POST('/batches/{id}/validate', { params: { path: { id } } })).data,
    onSuccess: () => invalidate(queryClient, jobKeys.batches),
  });
}

export function useApproveBatch(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ etag, options }: { etag: string; options: BatchApprove }) =>
      unwrap(
        await api.POST('/batches/{id}/approve', {
          params: { path: { id }, header: { 'if-match': etag } },
          body: options,
        }),
      ).data,
    onSuccess: () => invalidate(queryClient, jobKeys.batches),
  });
}

// --- exports ---

export function useExportList(cursor: string | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.exportList(cursor),
    queryFn: async () =>
      unwrap(
        await api.GET('/exports', {
          params: { query: { limit: 25, ...(cursor ? { cursor } : {}) } },
        }),
      ).data,
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      query.state.data?.items.some((e) => EXPORT_BUSY.includes(e.status)) ? POLL_MS : false,
  });
}

export function useCreateExport() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { format: ExportFormat; selection: ExportSelection }) =>
      unwrap(await api.POST('/exports', { body: input })).data,
    onSuccess: () => invalidate(queryClient, jobKeys.exports),
  });
}

/** A fresh download URL of a completed export (they are valid for 5 minutes). */
export function useExportDownload() {
  const api = useApi();
  return async (id: string): Promise<string> => {
    const { data } = unwrap(await api.GET('/exports/{id}', { params: { path: { id } } }));
    if (data.downloadUrl === null) throw new Error('The export has no file to download.');
    return data.downloadUrl;
  };
}

// --- metadata imports ---

export function useImportList(cursor: string | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.importList(cursor),
    queryFn: async () =>
      unwrap(
        await api.GET('/metadata-imports', {
          params: { query: { limit: 25, ...(cursor ? { cursor } : {}) } },
        }),
      ).data,
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      query.state.data?.items.some((i) => IMPORT_BUSY.includes(i.status)) ? POLL_MS * 2 : false,
  });
}

export function useImport(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.import(id),
    queryFn: async () =>
      unwrap(await api.GET('/metadata-imports/{id}', { params: { path: { id } } })).data,
    refetchInterval: (query) =>
      query.state.data && IMPORT_BUSY.includes(query.state.data.status) ? POLL_MS : false,
  });
}

export function useImportRows(
  id: string,
  options: { status?: ImportRowStatus | undefined; cursor?: string | undefined; poll?: boolean },
) {
  const api = useApi();
  return useQuery({
    queryKey: jobKeys.importRows(id, options.status, options.cursor),
    queryFn: async () =>
      unwrap(
        await api.GET('/metadata-imports/{id}/rows', {
          params: {
            path: { id },
            query: {
              limit: 50,
              ...(options.status ? { status: options.status } : {}),
              ...(options.cursor ? { cursor: options.cursor } : {}),
            },
          },
        }),
      ).data,
    placeholderData: keepPreviousData,
    refetchInterval: options.poll === true ? POLL_MS * 2 : false,
  });
}

export function useCreateImport() {
  const api = useApi();
  return async (input: { label: string | null; size: number }) =>
    unwrap(
      await api.POST('/metadata-imports', {
        body: { label: input.label, sheet: { size: input.size } },
      }),
    ).data;
}

export function useStartImport() {
  const api = useApi();
  const queryClient = useQueryClient();
  return async (id: string) => {
    const started = unwrap(
      await api.POST('/metadata-imports/{id}/start', { params: { path: { id } } }),
    ).data;
    await invalidate(queryClient, jobKeys.imports);
    return started;
  };
}
