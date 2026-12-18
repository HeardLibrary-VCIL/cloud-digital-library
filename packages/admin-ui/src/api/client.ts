import createClient, { type Client, type Middleware } from 'openapi-fetch';
import { ADMIN_API_BASE } from '../config.js';
import type { components, paths } from './schema.js';

/**
 * The Admin API client: `openapi-fetch` typed by `schema.d.ts`, which `openapi-typescript`
 * generates from the committed `openapi/admin.json` (a unit test fails while it is stale).
 */

export type Schemas = components['schemas'];
export type Work = Schemas['Work'];
export type WorkSummary = Schemas['WorkSummary'];
export type WorkPatch = Schemas['WorkPatch'];
export type ModsRecord = Schemas['ModsRecord'];
export type Collection = Schemas['Collection'];
/** A `GET /collections` item: the collection with its work count and up to two thumbnails. */
export type CollectionSummary = Schemas['CollectionSummary'];
export type CollectionCreate = Schemas['CollectionCreate'];
export type CollectionPatch = Schemas['CollectionPatch'];
export type FileSet = Schemas['FileSet'];
export type FileSetRole = Schemas['FileSetRole'];
/** A page of a PDF file set (S16d): its id is its IIIF image. */
export type FileSetPage = Schemas['FileSetPage'];
export type FileSetPageText = Schemas['FileSetPageText'];
export type WorkCollection = Schemas['WorkCollection'];
export type WorkRevision = Schemas['WorkRevision'];
export type CodedTerm = Schemas['CodedTerm'];
export type CodedTermScheme = Schemas['CodedTermScheme'];
export type Visibility = Schemas['Visibility'];
export type WorkType = Schemas['WorkType'];
export type WorkBehavior = Schemas['WorkBehavior'];
export type Me = Schemas['Me'];
export type Problem = Schemas['Problem'];
export type Batch = Schemas['Batch'];
export type BatchDetail = Schemas['BatchDetail'];
/** What approval sets for each work once its last file set is processed (ADR 0044). */
export type BatchApprove = Schemas['BatchApprove'];
export type BatchStatus = Schemas['BatchStatus'];
export type BatchRow = Schemas['BatchRow'];
export type RowStatus = Schemas['RowStatus'];
export type Issue = Schemas['Issue'];
export type Upload = Schemas['Upload'];
export type Export = Schemas['Export'];
export type ExportFormat = Schemas['ExportFormat'];
export type ExportSelection = Schemas['ExportSelection'];
export type MetadataImport = Schemas['MetadataImport'];
export type ImportRow = Schemas['ImportRow'];
export type ImportRowStatus = Schemas['ImportRowStatus'];
export type Role = NonNullable<Me['role']>;

export type AdminClient = Client<paths>;

/** A non-2xx answer, carrying the RFC 9457 problem when the API sent one. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly status: number,
    readonly problem: Problem | undefined,
    /** The resource's current ETag, sent with 412 responses. */
    readonly etag: string | null = null,
  ) {
    super(problem?.detail ?? problem?.title ?? `HTTP ${String(status)}`);
  }

  get type(): string | undefined {
    return this.problem?.type;
  }
}

function isProblem(value: unknown): value is Problem {
  return typeof value === 'object' && value !== null && 'type' in value && 'status' in value;
}

export interface ApiClientOptions {
  /** A current access token; undefined when signed out. */
  readonly getToken: () => Promise<string | undefined>;
  /** Called after a 401: the session is gone or the token was refused. */
  readonly onUnauthorized: () => void;
  readonly origin?: string;
  readonly fetch?: (input: Request) => Promise<Response>;
}

export function createAdminClient(options: ApiClientOptions): AdminClient {
  const client = createClient<paths>({
    baseUrl: `${options.origin ?? window.location.origin}${ADMIN_API_BASE}`,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  const auth: Middleware = {
    async onRequest({ request }) {
      const token = await options.getToken();
      if (token !== undefined) request.headers.set('authorization', `Bearer ${token}`);
      return request;
    },
    onResponse({ response }) {
      if (response.status === 401) options.onUnauthorized();
      return response;
    },
  };
  client.use(auth);
  return client;
}

/** The data of an `openapi-fetch` result, or an `ApiError` for anything else. */
export function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): {
  data: T;
  etag: string | null;
} {
  const etag = result.response.headers.get('etag');
  if (result.response.ok) return { data: result.data as T, etag };
  throw new ApiError(
    result.response.status,
    isProblem(result.error) ? result.error : undefined,
    etag,
  );
}

/** Field errors of a validation problem keyed by JSON pointer (e.g. `/mods/titleInfo/0/title`). */
export function validationErrors(error: unknown): Map<string, string> {
  const errors = new Map<string, string>();
  if (error instanceof ApiError && error.problem?.errors !== undefined) {
    for (const issue of error.problem.errors) {
      if (issue.in === 'body') errors.set(issue.pointer, issue.message);
    }
  }
  return errors;
}
