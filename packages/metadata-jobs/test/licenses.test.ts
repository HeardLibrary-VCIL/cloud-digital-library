import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every third-party package that ships inside the metadata-jobs Lambda must be listed in
 * THIRD_PARTY_LICENSES.md (ADR 0006). The bundle is rebuilt with the same entry point and
 * externals as the Api stack's CdlFunction (the AWS SDK comes from the runtime).
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const entry = join(import.meta.dirname, '..', 'src', 'lambda.ts');
const licenses = readFileSync(join(repoRoot, 'THIRD_PARTY_LICENSES.md'), 'utf8');

function packageOf(path: string): string | undefined {
  return /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];
}

describe('THIRD_PARTY_LICENSES.md', () => {
  it('lists every package bundled into the metadata-jobs Lambda', async () => {
    const { metafile } = await build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      mainFields: ['module', 'main'],
      external: ['@aws-sdk/*'],
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const bundled = [
      ...new Set(
        Object.keys(metafile.inputs)
          .map(packageOf)
          .filter((name) => name !== undefined),
      ),
    ].sort();
    expect(bundled).toEqual(expect.arrayContaining(['fflate', 'drizzle-orm', 'zod']));
    const start = licenses.indexOf('### `cdl-<stage>-metadata-jobs`');
    expect(start).toBeGreaterThan(-1);
    const section = licenses.slice(start, licenses.indexOf('\n### ', start + 1));
    for (const name of bundled) {
      expect(section, name).toContain(`| \`${name}\``);
    }
  });
});
