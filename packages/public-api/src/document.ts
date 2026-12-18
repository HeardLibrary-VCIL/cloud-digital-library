import { fileURLToPath } from 'node:url';

/** The committed Public API document; the CDK app reads it to create the HTTP API routes. */
export const PUBLIC_OPENAPI_FILE = fileURLToPath(
  new URL('../../../openapi/public.json', import.meta.url),
);
