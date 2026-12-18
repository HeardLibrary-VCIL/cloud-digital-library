import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'iiif-image',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    env: { POWERTOOLS_LOG_LEVEL: 'SILENT' },
    // Real sharp pipelines on fixture images; the first one loads libvips.
    testTimeout: 30_000,
  },
});
