import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every third-party package that ships inside the outbox-relay, collection-cascade,
 * cache-invalidator and content-embedder Lambdas must be listed in THIRD_PARTY_LICENSES.md
 * (ADR 0006). The bundles are rebuilt with the same entry points and externals as their
 * CdlFunctions (the AWS SDK comes from the runtime).
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const licenses = readFileSync(join(repoRoot, 'THIRD_PARTY_LICENSES.md'), 'utf8');

function packageOf(path: string): string | undefined {
  return /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];
}

async function bundledPackages(entry: string): Promise<string[]> {
  const { metafile } = await build({
    entryPoints: [join(import.meta.dirname, '..', 'src', 'lambda', entry)],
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
  return [
    ...new Set(
      Object.keys(metafile.inputs)
        .map(packageOf)
        .filter((name) => name !== undefined),
    ),
  ].sort();
}

function section(heading: string): string {
  const start = licenses.indexOf(heading);
  expect(start, heading).toBeGreaterThan(-1);
  return licenses.slice(start, licenses.indexOf('\n### ', start + 1));
}

describe('THIRD_PARTY_LICENSES.md', () => {
  it('lists every package bundled into the outbox-relay Lambda', async () => {
    const bundled = await bundledPackages('relay.ts');
    expect(bundled).toEqual(expect.arrayContaining(['drizzle-orm', 'zod']));
    const listed = section('### `cdl-<stage>-outbox-relay`');
    for (const name of bundled) expect(listed, name).toContain(`| \`${name}\``);
  });

  it('lists every package bundled into the collection-cascade Lambda', async () => {
    const bundled = await bundledPackages('cascade.ts');
    expect(bundled).toEqual(expect.arrayContaining(['drizzle-orm', 'zod']));
    const listed = section('### `cdl-<stage>-collection-cascade`');
    for (const name of bundled) expect(listed, name).toContain(`| \`${name}\``);
  });

  it('lists every package bundled into the cache-invalidator Lambda', async () => {
    const bundled = await bundledPackages('invalidate.ts');
    expect(bundled).toEqual(expect.arrayContaining(['zod']));
    expect(bundled).not.toContain('drizzle-orm');
    const listed = section('### `cdl-<stage>-cache-invalidator`');
    for (const name of bundled) expect(listed, name).toContain(`| \`${name}\``);
  });

  it('lists every package bundled into the content-embedder Lambda', async () => {
    const bundled = await bundledPackages('embed.ts');
    expect(bundled).toEqual(expect.arrayContaining(['@smithy/signature-v4', 'drizzle-orm']));
    const listed = section('### `cdl-<stage>-content-embedder`');
    for (const name of bundled) expect(listed, name).toContain(`| \`${name}\``);
  });
});
