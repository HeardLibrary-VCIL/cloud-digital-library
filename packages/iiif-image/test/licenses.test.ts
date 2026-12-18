import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every third-party package that ships inside the IIIF Lambda artifact must be listed in
 * THIRD_PARTY_LICENSES.md (ADR 0006). The bundle is rebuilt here with the same entry point and
 * externals as `IiifImageService`; sharp and its linux-arm64 dependencies are installed next to
 * the bundle instead, so they come from the lock file.
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const entry = join(import.meta.dirname, '..', 'src', 'serverless-iiif', 'index.ts');
const licenses = readFileSync(join(repoRoot, 'THIRD_PARTY_LICENSES.md'), 'utf8');

function packageOf(path: string): string | undefined {
  return /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];
}

async function bundledPackages(): Promise<string[]> {
  const { metafile } = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['sharp', '@aws-sdk/*'],
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const names = Object.keys(metafile.inputs).map(packageOf);
  return [...new Set(names.filter((name): name is string => name !== undefined))].sort();
}

/** sharp plus everything npm installs with it for linux-arm64 (glibc), per the lock file. */
function sharpRuntimePackages(): string[] {
  const lock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8')) as {
    packages: Record<
      string,
      { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
    >;
  };
  const sharp = lock.packages['node_modules/sharp'];
  const linuxArm64 = Object.keys(sharp?.optionalDependencies ?? {}).filter(
    (name) => name.endsWith('-linux-arm64') && !name.includes('wasm'),
  );
  return ['sharp', ...Object.keys(sharp?.dependencies ?? {}), ...linuxArm64].sort();
}

describe('THIRD_PARTY_LICENSES.md', () => {
  it('lists every package bundled into the IIIF Lambda', async () => {
    const bundled = await bundledPackages();
    expect(bundled).toContain('iiif-processor');
    for (const name of bundled) {
      expect(licenses, name).toContain(`| \`${name}\``);
    }
  });

  it('lists sharp and the linux-arm64 packages installed next to the bundle', () => {
    const runtime = sharpRuntimePackages();
    expect(runtime).toEqual(
      expect.arrayContaining(['sharp', '@img/sharp-linux-arm64', '@img/sharp-libvips-linux-arm64']),
    );
    for (const name of runtime) {
      expect(licenses, name).toContain(`| \`${name}\``);
    }
  });
});
