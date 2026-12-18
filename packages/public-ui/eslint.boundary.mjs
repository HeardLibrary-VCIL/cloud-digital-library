// @ts-check
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * The import boundary of the public site: it must keep working when this folder is copied out of
 * the repository on its own (`npm run pull-out`). Every import is either a relative path that
 * stays inside the package, `@/…` (the `src/` alias), a Node built-in, or an npm package this
 * package's own `package.json` declares. Nothing from the repository's other packages
 * (`@cdl/*`, `../../admin-ui/…`) and nothing only hoisted into a parent `node_modules`.
 */

const PACKAGE_ROOT = import.meta.dirname;
const manifest =
  /** @type {{ dependencies?: Record<string, string>, devDependencies?: Record<string, string> }} */ (
    JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
  );
const DECLARED = new Set([
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.devDependencies ?? {}),
]);
const BUILTINS = new Set(builtinModules);

/**
 * `@scope/name/sub/path` → `@scope/name`; `name/sub` → `name`.
 * @param {string} specifier
 */
function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

/**
 * Why `specifier`, imported from `filename`, crosses the boundary; undefined when it does not.
 * @param {string} specifier
 * @param {string} filename
 * @param {string} [root]
 * @param {ReadonlySet<string>} [declared]
 * @returns {string | undefined}
 */
export function boundaryProblem(specifier, filename, root = PACKAGE_ROOT, declared = DECLARED) {
  const path = specifier.replace(/[?#].*$/, '');
  if (path.startsWith('node:') || BUILTINS.has(path)) return undefined;
  if (path === '@' || path.startsWith('@/')) return undefined;
  if (path.startsWith('.')) {
    const target = relative(root, resolve(dirname(filename), path));
    return target.startsWith('..') || isAbsolute(target)
      ? `'${specifier}' leaves packages/public-ui; copy what you need into the package instead`
      : undefined;
  }
  if (path.startsWith('/') || isAbsolute(path)) {
    return `'${specifier}' is an absolute path; import relative to the file or through '@/'`;
  }
  if (path.startsWith('@cdl/')) {
    return `'${specifier}' is a repository package; the public site depends on npm packages only`;
  }
  const name = packageName(path);
  return declared.has(name)
    ? undefined
    : `'${name}' is not declared in packages/public-ui/package.json; add it there (hoisted copies vanish when the package is pulled out)`;
}

/** @type {import('eslint').Rule.RuleModule} */
const packageBoundary = {
  meta: {
    type: 'problem',
    docs: { description: 'Imports stay inside packages/public-ui or name a declared npm package' },
    schema: [],
  },
  create(context) {
    /** @param {import('estree').Node | null | undefined} source */
    function check(source) {
      if (source?.type !== 'Literal' || typeof source.value !== 'string') return;
      const problem = boundaryProblem(source.value, context.filename);
      if (problem !== undefined) context.report({ node: source, message: problem });
    }
    return {
      ImportDeclaration: (node) => {
        check(node.source);
      },
      ExportNamedDeclaration: (node) => {
        check(node.source);
      },
      ExportAllDeclaration: (node) => {
        check(node.source);
      },
      ImportExpression: (node) => {
        check(node.source);
      },
      /** `import('x').T` in type positions (typescript-eslint names the literal differently by version). */
      TSImportType: (
        /** @type {{ source?: import('estree').Node, argument?: { literal?: import('estree').Node } }} */ node,
      ) => {
        check(node.source ?? node.argument?.literal);
      },
    };
  },
};

export const boundaryPlugin = { rules: { 'package-boundary': packageBoundary } };
