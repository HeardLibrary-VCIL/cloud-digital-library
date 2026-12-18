# 0010. Author the MODS profile in zod and emit its JSON Schema

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team
- **Slice:** S2

## Context

The build plan (§6.5) asks for the CU MODS profile as a JSON Schema with validation. The same
shape is needed as TypeScript types (every package that touches `works.mods`), as request and
response schemas in the admin API's OpenAPI document (S4 uses `@hono/zod-openapi`, §6.6) and as
a document the admin UI renders its profile-driven editor from (`GET /profile`, S8). Some rules
cannot be written in JSON Schema at all or only awkwardly: EDTF validity, "exactly one title
without a type", the rightsstatements.org URI list, XML-safe text.

## Decision

We author the profile once in zod 4 (`packages/domain/src/profile.ts`) and derive everything
else from it:

- `validateRecord` is the zod schema plus refinements for the rules above;
- the TypeScript types are `z.infer` of the schema;
- `schema/mods-profile.schema.json` (draft 2020-12, `$id` `urn:cdl:mods-profile:<version>`) is
  emitted by `npm run emit-schema -w @cdl/domain`, committed, and checked by a test that fails
  while it is stale. Its `$comment` names the rules only `validateRecord` enforces, and Ajv
  checks in tests that it accepts the golden records and rejects structural errors;
- the CSV columns are derived from the schema (ADR 0012).

Records are **canonical**: optional values are absent (zod `exactOptional`, so even an explicit
`undefined` is rejected), lists are non-empty, objects strict, text trimmed. The profile carries
its own semantic version (`MODS_PROFILE_VERSION`, stored in `works.profile_version`).

## Alternatives considered

- **Hand-written JSON Schema + Ajv** — the schema would be the source, but types need a second
  tool (json-schema-to-ts), the OpenAPI document would duplicate it, and the custom rules would
  still be code beside it.
- **MODS XSD as the profile** — the XSD describes all of MODS, not CU's subset, and is unusable
  for JSON documents, forms or CSV.

## Consequences

- One edit to `profile.ts` updates validation, types, the served schema and the CSV columns;
  the stale-schema test makes the regeneration step impossible to forget.
- Consumers of the JSON Schema alone (e.g. the UI) get structural validation only; the server
  always runs `validateRecord`.
- Changing the profile is a versioned change: bump `MODS_PROFILE_VERSION`, and add a data
  migration when stored records no longer validate.
