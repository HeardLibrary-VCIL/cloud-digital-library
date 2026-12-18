// @ts-check
import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { boundaryPlugin } from './eslint.boundary.mjs';

/**
 * The public site's own lint setup. ESLint 10 looks configs up from each file's directory, so
 * this file also applies when the repository root runs `npm run lint`, and the package lints the
 * same way once it is pulled out of the repository.
 */
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      // Generated from src/api/public-api.openapi.json (npm run api:update).
      'src/api/schema.d.ts',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'public-ui': boundaryPlugin },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      eqeqeq: ['error', 'always'],
      // The import boundary (README "Standalone"): npm packages only, nothing from the repository.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@cdl/*'],
              message:
                'The public site depends on npm packages only, never on repository packages.',
            },
          ],
        },
      ],
      'public-ui/package-boundary': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}'],
    ...reactHooks.configs.flat['recommended-latest'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  prettier,
);
