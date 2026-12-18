// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const SCHEMA = join(root, 'src', 'api', 'schema.d.ts');

describe('src/api/schema.d.ts', () => {
  it('is generated from the committed openapi/admin.json (run `npm run generate-api-types -w @cdl/admin-ui`)', async () => {
    // The package's exports hide its bin; locate it next to the resolved entry point.
    const entry = createRequire(import.meta.url).resolve('openapi-typescript');
    const cli = join(entry.slice(0, entry.lastIndexOf('/dist/')), 'bin', 'cli.js');
    const generated = execFileSync(
      process.execPath,
      [cli, join(root, '..', '..', 'openapi', 'admin.json')],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const options = (await resolveConfig(SCHEMA)) ?? {};
    expect(readFileSync(SCHEMA, 'utf8')).toBe(
      await format(generated, { ...options, filepath: SCHEMA }),
    );
  });
});
