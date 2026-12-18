/**
 * The pull-out test: proves the public site needs nothing from the repository around it. It
 * copies this package (without `node_modules` and build output) to a temporary folder, installs
 * its dependencies from the npm registry on their own, then lints, type-checks, tests and builds
 * it there. Root `npm run verify` runs it; `--keep` leaves the copy for inspection.
 *
 *   npm run pull-out [-- --keep]
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const source = join(import.meta.dirname, '..');
const keep = process.argv.includes('--keep');
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.vite']);

const parent = mkdtempSync(join(tmpdir(), 'cdl-public-ui-pull-out-'));
const target = join(parent, 'public-ui');
cpSync(source, target, {
  recursive: true,
  filter: (path) => !SKIP.has(basename(path)),
});

// Nothing of the surrounding npm run may leak in: no workspace flags, no repository prefix.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name) && name !== 'INIT_CWD'),
);

function run(...args: string[]) {
  console.log(`\n$ npm ${args.join(' ')}   (in ${target})`);
  execFileSync('npm', args, { cwd: target, env, stdio: 'inherit' });
}

let passed = false;
try {
  run('install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline');
  run('run', 'lint');
  run('run', 'typecheck');
  run('run', 'format:check');
  run('test');
  run('run', 'build');
  if (!existsSync(join(target, 'dist', 'index.html')))
    throw new Error('the build wrote no index.html');
  passed = true;
  console.log('\nPull-out test passed: packages/public-ui builds and tests on its own.');
} finally {
  if (passed && !keep) rmSync(parent, { recursive: true, force: true });
  else console.log(`The pulled-out copy is in ${target}`);
}
