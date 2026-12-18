/**
 * Writes the Public API's OpenAPI document to openapi/public.json. Run it after changing a
 * route or schema (`npm run emit-openapi -w @cdl/public-api`); test/app.test.ts fails while the
 * committed file is stale, and the CDK app creates one HTTP API route per operation in it.
 */
import { writeFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { publicOpenApiDocument } from '../src/app.js';
import { PUBLIC_OPENAPI_FILE } from '../src/document.js';

const options = (await resolveConfig(PUBLIC_OPENAPI_FILE)) ?? {};
writeFileSync(
  PUBLIC_OPENAPI_FILE,
  await format(JSON.stringify(publicOpenApiDocument()), {
    ...options,
    filepath: PUBLIC_OPENAPI_FILE,
  }),
);
console.log(`wrote ${PUBLIC_OPENAPI_FILE}`);
