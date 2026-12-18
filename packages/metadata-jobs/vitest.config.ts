import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'metadata-jobs',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    env: { POWERTOOLS_LOG_LEVEL: 'SILENT', TZ: 'UTC' },
    // Each PGlite instance boots a WebAssembly Postgres (about a second).
    testTimeout: 30_000,
  },
});
