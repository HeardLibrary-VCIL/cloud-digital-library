import { fileURLToPath } from 'node:url';

/** The committed Admin API document; the CDK app reads it to create the HTTP API routes. */
export const ADMIN_OPENAPI_FILE = fileURLToPath(
  new URL('../../../openapi/admin.json', import.meta.url),
);
