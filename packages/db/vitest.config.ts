import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'db',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Each PGlite instance boots a WebAssembly Postgres (about a second).
    testTimeout: 30_000,
  },
});
