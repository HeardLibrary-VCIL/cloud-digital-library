import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'importers',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // XSD validation runs libxml2 (WebAssembly) in a worker thread.
    testTimeout: 30_000,
  },
});
