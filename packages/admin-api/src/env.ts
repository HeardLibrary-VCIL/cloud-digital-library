import type { Database } from '@cdl/db';
import type { Principal } from './auth.js';
import type { IngestPorts } from './ingest.js';
import type { JobPorts } from './jobs.js';

/**
 * What the Lambda adapter binds per request: the API Gateway (payload v2) event, of which the
 * app reads only the JWT authorizer's verified claims and the request id.
 */
export interface AdminBindings {
  readonly event?: {
    readonly requestContext?: {
      readonly requestId?: string;
      readonly authorizer?: { readonly jwt?: { readonly claims?: Record<string, unknown> } };
    };
  };
}

export interface AdminEnv {
  Bindings: AdminBindings;
  Variables: { principal: Principal; db: Database; ingest: IngestPorts; jobs: JobPorts };
}
