import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';

/** Name of the asset listing every third-party package in the bundle with its license text. */
export const LICENSES_ASSET = 'third-party-licenses.txt';

export interface BundledPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly licenseText: string | undefined;
  /** NOTICE and third-party license files the package ships (Apache-2.0 §4(d)). */
  readonly notices: readonly string[];
}

/** `/x/node_modules/@scope/pkg/dist/a.js` → [`/x/node_modules/@scope/pkg`, `@scope/pkg`]. */
function packageOf(moduleId: string): [string, string] | undefined {
  const match = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(moduleId.replace(/^\0/, ''));
  return match?.[1] !== undefined && match[2] !== undefined ? [match[1], match[2]] : undefined;
}

function describePackage(dir: string, name: string): BundledPackage {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    version?: string;
    license?: string;
  };
  const files = readdirSync(dir);
  const licenseFile = files.find((file) => /^(licen[cs]e|copying)(\.|$)/i.test(file));
  const read = (file: string) => readFileSync(join(dir, file), 'utf8').trim();
  return {
    name,
    version: manifest.version ?? 'unknown',
    license: manifest.license ?? 'UNKNOWN',
    licenseText: licenseFile !== undefined ? read(licenseFile) : undefined,
    notices: files
      .filter((file) => /^(notice|third-party-licen[cs]es)(\.|$)/i.test(file))
      .map(read),
  };
}

/**
 * Emits `third-party-licenses.txt` next to the bundle: every npm package whose code ends up in
 * the browser bundle, with its version, declared license and license text. Apache-2.0 and BSD
 * require the notice to travel with redistributed (minified) code; THIRD_PARTY_LICENSES.md lists
 * the same packages (checked by `test/licenses.test.ts`).
 */
export function thirdPartyLicenses(onPackages?: (packages: BundledPackage[]) => void): Plugin {
  return {
    name: 'cdl-third-party-licenses',
    apply: 'build',
    generateBundle(_options, bundle) {
      const found = new Map<string, BundledPackage>();
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const id of output.moduleIds) {
          const pkg = packageOf(id);
          if (pkg === undefined || found.has(pkg[1])) continue;
          // Nested package.json files (e.g. `dist/esm/package.json`) mark module type only.
          let dir = pkg[0];
          while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
          found.set(pkg[1], describePackage(dir, pkg[1]));
        }
      }
      const packages = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
      onPackages?.(packages);
      this.emitFile({
        type: 'asset',
        fileName: LICENSES_ASSET,
        source: [
          'Third-party software in the Cloud Digital Library staff UI bundle.',
          '',
          ...packages.flatMap((p) => [
            '='.repeat(78),
            `${p.name}@${p.version} (${p.license})`,
            '='.repeat(78),
            p.licenseText ?? '(no license file in the package; see its declared license)',
            ...p.notices.flatMap((notice) => ['', '-'.repeat(78), notice]),
            '',
          ]),
        ].join('\n'),
      });
    },
  };
}
