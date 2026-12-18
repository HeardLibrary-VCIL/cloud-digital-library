import type { Database, SearchPort } from '@cdl/db';
import type { QueryVectors } from './query-vectors.js';

/** What the Lambda adapter binds per request: the HTTP API (payload v2) event. */
export interface PublicBindings {
  readonly event?: { readonly requestContext?: { readonly requestId?: string } };
}

export interface PublicEnv {
  Bindings: PublicBindings;
  /** `vectors`: query vectors for image matches; undefined while they are switched off. */
  Variables: { db: Database; search: SearchPort; vectors: QueryVectors | undefined };
}
