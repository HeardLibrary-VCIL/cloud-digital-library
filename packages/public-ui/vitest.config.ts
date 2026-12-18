import react from '@vitejs/plugin-react';
import { defineProject } from 'vitest/config';
import { SRC_ALIAS } from './vite.config.js';

export default defineProject({
  plugins: [react()],
  resolve: { alias: SRC_ALIAS },
  test: {
    name: 'public-ui',
    include: ['test/**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    setupFiles: ['test/setup.ts'],
    env: { TZ: 'UTC' },
    testTimeout: 30_000,
  },
});
