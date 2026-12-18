/**
 * Writes the Admin API's OpenAPI document to openapi/admin.json. Run it after changing a route
 * or schema (`npm run emit-openapi -w @cdl/admin-api`); test/openapi.test.ts fails while the
 * committed file is stale, and the CDK app creates one HTTP API route per operation in it.
 */
import { writeFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { adminOpenApiDocument } from '../src/app.js';
import { ADMIN_OPENAPI_FILE } from '../src/document.js';

const options = (await resolveConfig(ADMIN_OPENAPI_FILE)) ?? {};
writeFileSync(
  ADMIN_OPENAPI_FILE,
  await format(JSON.stringify(adminOpenApiDocument()), {
    ...options,
    filepath: ADMIN_OPENAPI_FILE,
  }),
);
console.log(`wrote ${ADMIN_OPENAPI_FILE}`);
