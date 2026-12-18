import { defineConfig } from 'vitest/config';

// Integration tests run only through `npm run test:integration -- --stage <stage>` (see
// scripts/test-integration.sh); `npm test` never touches AWS.
export default defineConfig({
  test: {
    name: 'integration',
    root: import.meta.dirname,
    include: ['**/*.test.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // One stage, shared fixtures: run files one after another.
    fileParallelism: false,
  },
});
