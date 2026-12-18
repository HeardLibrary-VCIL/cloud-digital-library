import { defineConfig } from 'vitest/config';

// Each workspace owns its own vitest config; root-level tests (scripts/) form one more project.
export default defineConfig({
  test: {
    projects: [
      'infra',
      'packages/*/vitest.config.ts',
      {
        test: {
          name: 'scripts',
          include: ['scripts/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
});
