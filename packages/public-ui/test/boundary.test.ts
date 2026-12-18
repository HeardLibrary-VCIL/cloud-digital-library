// @vitest-environment node
import { Linter } from 'eslint';
import { join } from 'node:path';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { boundaryPlugin, boundaryProblem } from '../eslint.boundary.mjs';

/** The import boundary that keeps the package standalone (README "Standalone"). */

const root = join(import.meta.dirname, '..');
const file = join(root, 'src', 'pages', 'Example.tsx');

describe('the import boundary', () => {
  it.each([
    ['react'],
    ['@tanstack/react-query'],
    ['@testing-library/jest-dom/vitest'],
    ['node:path'],
    ['./Other.js'],
    ['../components/layout.js'],
    ['@/components/ui/button'],
    ['./tokens.css?inline'],
  ])('allows %s', (specifier) => {
    expect(boundaryProblem(specifier, file)).toBeUndefined();
  });

  it.each([
    ['@cdl/domain', /repository package/],
    ['../../../admin-ui/src/lib/utils.js', /leaves packages\/public-ui/],
    ['../../../../openapi/public.json', /leaves packages\/public-ui/],
    ['/Users/someone/cdl/packages/db/src/index.ts', /absolute path/],
    // Hoisted into the repository's node_modules by another workspace, but not declared here.
    ['drizzle-orm', /not declared/],
    ['@aws-sdk/client-s3', /not declared/],
  ])('refuses %s', (specifier, reason) => {
    expect(boundaryProblem(specifier, file)).toMatch(reason);
  });

  it('runs as a lint rule on imports, re-exports, dynamic imports and type imports', () => {
    const linter = new Linter({ configType: 'flat' });
    const messages = linter.verify(
      [
        "import { profile } from '@cdl/domain';",
        "export { cn } from '../../../admin-ui/src/lib/utils.js';",
        "export * from 'drizzle-orm';",
        "const lazy = () => import('../../../admin-ui/src/app/App.js');",
        "type Db = import('@cdl/db').Db;",
        "import { useState } from 'react';",
      ].join('\n'),
      [
        {
          files: ['**/*.tsx'],
          languageOptions: { parser: tseslint.parser },
          plugins: { 'public-ui': boundaryPlugin },
          rules: { 'public-ui/package-boundary': 'error' },
        },
      ],
      { filename: file },
    );
    expect(messages.map((message) => message.line)).toEqual([1, 2, 3, 4, 5]);
  });
});
