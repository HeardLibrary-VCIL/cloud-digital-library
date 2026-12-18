import { defineConfig } from 'drizzle-kit';

// `npm run db:generate -w @cdl/db` diffs src/schema.ts against the latest snapshot in
// migrations/meta and writes the next SQL migration. Never edit a migration once committed.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  strict: true,
  verbose: true,
});
