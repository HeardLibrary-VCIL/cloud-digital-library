# packages

One npm workspace per application package (build plan §6.3). Slices add them as they need them:

| Package          | Contents                                                       | Slice    |
| ---------------- | -------------------------------------------------------------- | -------- |
| `domain/`        | MODS profile (JSON Schema), EDTF, MODS XML, CSV⇄profile        | S2       |
| `db/`            | drizzle schema, SQL migrations, repositories, Data API/PGlite  | S1       |
| `admin-api/`     | Hono admin API on Lambda; emits `openapi/admin.json`           | S4       |
| `public-api/`    | search (keyword + image matches), works, collections; IIIF 3   | S6–S14b  |
| `ingest/`        | validate, mime, digest, exif, master, pyramid, finalize        | S5a–S5b  |
| `metadata-jobs/` | CSV and MODS zip exports, CSV metadata re-import               | S9       |
| `importers/`     | LUNA CSV exports -> MODS profile records and ingest sheets     | —        |
| `iiif-image/`    | vendored serverless-iiif wrapper (Apache-2.0) + iiif-processor | S3       |
| `events/`        | relay, cascade, CDN invalidator, content embedder, Nova MME,   | S11, S14 |
|                  | TranscribeFileSet steps (Check, chunker, Collect)              | S2 (AV)  |
| `admin-ui/`      | React + Vite + shadcn/ui on Base UI + Tailwind (ADR 0030)      | S8, U0+  |
| `public-ui/`     | standalone public site (SPA) on the Public API; npm deps only  | P0+      |
| `testing/`       | shared fixtures and factories                                  | S1+      |

Each package has its own `package.json` (name `@cdl/<dir>`), a `tsconfig.json` extending
`../../tsconfig.base.json` (except `public-ui/`, which stands alone: see its README), a
`typecheck` script and, if it has tests, a `vitest.config.ts` using `defineProject` (the root
`vitest.config.ts` picks up every `packages/*/vitest.config.ts`).
