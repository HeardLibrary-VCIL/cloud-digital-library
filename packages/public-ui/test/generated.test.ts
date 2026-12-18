// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateApiTypes } from '../scripts/api-types.ts';

const api = join(import.meta.dirname, '..', 'src', 'api');
const SCHEMA = join(api, 'schema.d.ts');

describe('src/api/schema.d.ts', () => {
  it('is generated from the vendored public-api.openapi.json (run `npm run api:update -- <document>`)', async () => {
    const document: unknown = JSON.parse(
      readFileSync(join(api, 'public-api.openapi.json'), 'utf8'),
    );
    expect(readFileSync(SCHEMA, 'utf8')).toBe(await generateApiTypes(document, SCHEMA));
  });
});
