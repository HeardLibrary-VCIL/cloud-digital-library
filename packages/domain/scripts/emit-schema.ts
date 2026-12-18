/**
 * Writes the profile's JSON Schema to schema/mods-profile.schema.json. Run it after changing
 * src/profile.ts (`npm run emit-schema -w @cdl/domain`); test/profile.test.ts fails while the
 * committed file is stale.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { profileJsonSchema } from '../src/profile.js';

const target = fileURLToPath(new URL('../schema/mods-profile.schema.json', import.meta.url));
const options = (await resolveConfig(target)) ?? {};
writeFileSync(
  target,
  await format(JSON.stringify(profileJsonSchema()), { ...options, filepath: target }),
);
console.log(`wrote ${target}`);
