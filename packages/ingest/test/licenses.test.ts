import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every third-party package that ships inside an ingest Lambda must be listed in
 * THIRD_PARTY_LICENSES.md (ADR 0006). The bundles are rebuilt with the same entry points and
 * externals as the Ingest stack's CdlFunctions (the AWS SDK comes from the runtime, except in the
 * probe bundle; sharp is installed next to the pyramid bundle, and its packages are listed
 * separately).
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const lambdaDir = join(import.meta.dirname, '..', 'src', 'lambda');
const licenses = readFileSync(join(repoRoot, 'THIRD_PARTY_LICENSES.md'), 'utf8');

function packageOf(path: string): string | undefined {
  return /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];
}

function section(heading: string): string {
  const start = licenses.indexOf(heading);
  expect(start, heading).toBeGreaterThan(-1);
  return licenses.slice(start, licenses.indexOf('\n### ', start + 1));
}

async function bundled(
  entry: string,
  external: readonly string[] = [],
  options: { readonly bundleAwsSdk?: boolean } = {},
): Promise<string[]> {
  const { metafile } = await build({
    entryPoints: [join(lambdaDir, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    mainFields: ['module', 'main'],
    external: [...(options.bundleAwsSdk === true ? [] : ['@aws-sdk/*']), ...external],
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

const validator = section('### `cdl-<stage>-ingest-validate`');
const steps = section(
  '### `cdl-<stage>-ingest-{batch,mime,digest,exif,master,pyramid,media-collect,pdf-split,pdf-page,pdf-cover,tiff-split,finalize}`',
);
const probe = section('### `cdl-<stage>-ingest-probe`');
/** Required at run time from `node_modules/` beside the pyramid bundle (not bundled). */
const OPENJPEG = '@cornerstonejs/codec-openjpeg';

describe('THIRD_PARTY_LICENSES.md', () => {
  it('lists every package bundled into the ingest-validate Lambda', async () => {
    const packages = await bundled('validate.ts');
    expect(packages).toEqual(expect.arrayContaining(['file-type', 'drizzle-orm', 'zod']));
    for (const name of packages) expect(validator, name).toContain(`| \`${name}\``);
  });

  it.each([
    'batch',
    'mime',
    'digest',
    'exif',
    'master',
    'pyramid',
    'media-collect',
    'pdf-split',
    'pdf-page',
    'pdf-cover',
    'tiff-split',
    'finalize',
  ])('lists every package bundled into the ingest-%s Lambda', async (name) => {
    const packages = await bundled(
      `${name}.ts`,
      name === 'pyramid' || name === 'pdf-page' ? ['sharp'] : [],
    );
    // Only the steps that need them carry exifr and PDFium; sharp and OpenJPEG are never bundled.
    expect(packages.includes('exifr')).toBe(name === 'exif');
    expect(packages.includes('@hyzyla/pdfium')).toBe(name === 'pdf-split' || name === 'pdf-page');
    expect(packages).not.toContain('sharp');
    expect(packages).not.toContain(OPENJPEG);
    for (const pkg of packages) {
      expect(`${validator}${steps}`, `${name}: ${pkg}`).toContain(`| \`${pkg}\``);
    }
  });

  it('lists every package bundled into the ingest-probe Lambda, the AWS SDK included', async () => {
    const packages = await bundled('probe.ts', [], { bundleAwsSdk: true });
    expect(packages).toContain('@aws-sdk/client-mediaconvert');
    for (const pkg of packages) expect(`${validator}${probe}`, pkg).toContain(`| \`${pkg}\``);
  });

  it('lists the sharp and OpenJPEG packages installed next to the pyramid bundle', () => {
    for (const name of [
      'sharp',
      '@img/sharp-linux-arm64',
      '@img/sharp-libvips-linux-arm64',
      OPENJPEG,
    ]) {
      expect(steps, name).toContain(`| \`${name}\``);
    }
  });
});
