# Third-party licenses

This repository is MIT-licensed ([LICENSE](LICENSE), [ADR 0007](docs/adr/0007-mit-repository-license.md)).
Code copied from other projects keeps its own license. This file records every such copy;
[NOTICE](NOTICE) carries the matching attribution.

## Policy (ADR 0006)

- Copy code only when its license is **Apache-2.0 or MIT** and is declared either by a
  repository `LICENSE` file or, for the Northwestern University Libraries (NUL) repositories
  that have none, by the `license` field of the `package.json` that covers the copied files.
- Code without any license declaration is **reference only**: read it, never copy it.
- Copied files keep their original copyright and license headers. Apache-2.0 sources also get
  their upstream `LICENSE` file placed next to them, plus any upstream `NOTICE` content in
  [NOTICE](NOTICE).
- Every copy gets a row below in the same commit that adds it, with the upstream commit SHA.

## Copied or adapted source code

| Path in this repo                                                                                          | Upstream source (commit)                                                                                                                        | License    | Evidence                                                                                                                                                | Added in |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `packages/iiif-image/src/serverless-iiif/*.ts` (modified)                                                  | samvera/serverless-iiif `src/{contracts,helpers,index,resolvers,streamify}.ts` (`98f20a27a5830e1eb34ef4280cc1f88718513340`)                     | Apache-2.0 | Repo `LICENSE` and `LICENSE.txt` ("Copyright 2019 Northwestern University"); GitHub API `license: Apache-2.0`; `package.json` `"license": "Apache-2.0"` | S3       |
| `packages/ingest/src/pyramid/create-tiled-tiff.ts` (modified)                                              | samvera/serverless-iiif `src/utils/create-tiled-tiff.ts` (`98f20a27a5830e1eb34ef4280cc1f88718513340`)                                           | Apache-2.0 | Same repository and evidence as the row above                                                                                                           | S5b      |
| `packages/admin-ui/src/components/ui/*.tsx`, `src/hooks/use-mobile.ts`, `src/styles/shadcn.css` (modified) | shadcn-ui/ui registry, style `base-nova`, via `shadcn` CLI 4.21.4 (`2d3f1cd436b18ea12f24130de4df781355925b08`)                                  | MIT        | Repo `LICENSE.md` ("Copyright (c) 2023 shadcn"); npm `shadcn` `"license": "MIT"`                                                                        | U0       |
| `packages/admin-ui/src/styles/base.css` (adapted)                                                          | tailwindlabs/tailwindcss `packages/tailwindcss/preflight.css`, npm `tailwindcss` 4.3.3                                                          | MIT        | Package `LICENSE` ("Copyright (c) Tailwind Labs, Inc."); `package.json` `"license": "MIT"`                                                              | U0       |
| `packages/public-ui/src/components/ui/*.tsx`, `src/styles/shadcn.css` (modified)                           | shadcn-ui/ui registry, style `base-nova`, via `shadcn` CLI 4.21.4 (`2d3f1cd436b18ea12f24130de4df781355925b08`), copied from `packages/admin-ui` | MIT        | Repo `LICENSE.md` ("Copyright (c) 2023 shadcn"); npm `shadcn` `"license": "MIT"`                                                                        | P0       |

The vendored wrapper keeps the upstream `LICENSE` in
[packages/iiif-image/src/serverless-iiif/](packages/iiif-image/src/serverless-iiif/README.md),
whose README lists every modification; each file carries a header naming its source and changes.
The lifted pyramid builder does the same in
[packages/ingest/src/pyramid/](packages/ingest/src/pyramid/README.md).
The shadcn/ui components keep the upstream MIT `LICENSE.md` in
[packages/admin-ui/src/components/ui/](packages/admin-ui/src/components/ui/README.md), whose
README lists the changes; `base.css` and `shadcn.css` carry headers naming their sources.
The public site's copies (ADR 0031) keep the same `LICENSE.md` in
[packages/public-ui/src/components/ui/](packages/public-ui/src/components/ui/README.md).

### Planned (from the build plan reuse matrix, §6.7)

| Planned path                  | Upstream source                          | License | Evidence                                                     | Slice |
| ----------------------------- | ---------------------------------------- | ------- | ------------------------------------------------------------ | ----- |
| `packages/public-api/src/oai` | nulib/dc-api-v2 `api/src/handlers/oai/*` | MIT     | `api/package.json:7` (`"license": "MIT"`); no repo `LICENSE` | S10   |

### Test fixtures (not shipped)

Files used only by tests: schemas that validate generated XML and the IIIF validator's test
image (uploaded to a stage only for the run of the integration tests). They are never bundled
into a deployed artifact; checksums and source URLs for the schemas are in [packages/domain/test/xsd/README.md](packages/domain/test/xsd/README.md).

| Path in this repo                                                            | Upstream source                                                                                                                                                            | License / status                                                                    | Added in |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------- |
| `packages/domain/test/xsd/mods-3-8.xsd`                                      | Library of Congress, MODS 3.8 schema (`loc.gov/standards/mods/v3`)                                                                                                         | Work of the U.S. federal government; not subject to U.S. copyright (17 U.S.C. §105) | S2       |
| `packages/domain/test/xsd/xlink.xsd`                                         | Library of Congress, METS XLink schema v2 (`loc.gov/standards/xlink`)                                                                                                      | Work of the U.S. federal government; not subject to U.S. copyright (17 U.S.C. §105) | S2       |
| `packages/domain/test/xsd/xml.xsd`                                           | W3C schema for the `xml:` namespace, as redistributed by LoC for MODS                                                                                                      | W3C Software and Document License                                                   | S2       |
| `packages/iiif-image/test/fixtures/67352ccc-d1b0-11e1-89ae-279075081939.png` | IIIF/image-validator `html/67352ccc-d1b0-11e1-89ae-279075081939.png` at `f05e365a1cb28f8707cbd50466a86d8f611d1ab8` (the IIIF Image API validator's test image, unmodified) | Apache-2.0 (repo `LICENSE.txt`; GitHub API `license: Apache-2.0`)                   | S3       |

Meadow's `lambdas/mime-type`, `exif` and `digester` are **rewritten**, not copied (the EXIF tag
list in `packages/ingest/src/process/exif.ts` is factual data: TIFF 6.0 tag numbers and names); Meadow's Elixir application, treetop-discovery and dc-nextjs are
reference only because they declare no license. The pairtree layout (ADR 0015) is our own
design, informed by Meadow's (no code copied).
The IIIF Presentation 3 builders in `packages/public-api/src/iiif/` (S7, ADR 0022) are written
from the IIIF specification; nulib/dc-api-v2's `api/src/api/response/iiif/*` (package-declared
MIT) served as a reference for which properties to emit, and no code was copied from it.

### Test tools fetched at run time (not vendored, never shipped)

| Tool                                                                    | Used by                                                               | License / status                                                                                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| IIIF Image API validator (`iiif-validator` 1.0.5, PyPI)                 | `scripts/iiif-validator.sh` (S3)                                      | Apache-2.0                                                                                                           |
| IIIF Presentation API validator (`IIIF/presentation-validator`, pinned) | `scripts/presentation-validator.sh` (S7)                              | No license declared (GitHub API `license: null`); run as a tool from its source, nothing copied into this repository |
| Mirador 4.2.6 (`dist/mirador.min.js` from unpkg, SRI-pinned)            | `tests/integration/support/mirador.html`, the Mirador smoke test (S7) | Apache-2.0 (npm `license`)                                                                                           |

## Vocabulary data

The coded-term seeds in `packages/db/src/seeds/coded-terms/` are regenerated from their
publishers by `packages/db/scripts/generate-coded-terms.ts` (ADR 0017); each file records its
source, license and retrieval date.

| Seed file               | Source                                                                    | License                                         |
| ----------------------- | ------------------------------------------------------------------------- | ----------------------------------------------- |
| `rights_statement.json` | RightsStatements.org data model (`rightsstatements/data-model`, pinned)   | CC0-1.0                                         |
| `license.json`          | Creative Commons license metadata (RDF at each license URI)               | License names and URIs are facts; CC trademarks |
| `marc_relator.json`     | Library of Congress MARC Code List for Relators (`id.loc.gov/vocabulary`) | Public domain (US Government work)              |

## Runtime dependencies bundled into deployed artifacts

npm dependencies keep their own licenses through `node_modules` and are not vendored. Packages
that end up inside a Lambda artifact are listed here; `packages/iiif-image/test/licenses.test.ts`
fails when the IIIF bundle gains a package that is missing from this table.

### `cdl-<stage>-iiif-image` (esbuild bundle + `node_modules/` installed for linux-arm64)

| Package                          | License           | How it ships                                         |
| -------------------------------- | ----------------- | ---------------------------------------------------- |
| `iiif-processor`                 | Apache-2.0        | bundled                                              |
| `lambda-stream`                  | MIT               | bundled                                              |
| `debug`                          | MIT               | bundled                                              |
| `ms`                             | MIT               | bundled                                              |
| `supports-color`                 | MIT               | bundled                                              |
| `has-flag`                       | MIT               | bundled                                              |
| `mime-types`                     | MIT               | bundled                                              |
| `mime-db`                        | MIT               | bundled                                              |
| `@aws-lambda-powertools/logger`  | MIT-0             | bundled                                              |
| `@aws-lambda-powertools/commons` | MIT-0             | bundled                                              |
| `@aws/lambda-invoke-store`       | Apache-2.0        | bundled                                              |
| `sharp`                          | Apache-2.0        | `node_modules/`                                      |
| `@img/sharp-linux-arm64`         | Apache-2.0        | `node_modules/` (native addon)                       |
| `@img/sharp-libvips-linux-arm64` | LGPL-3.0-or-later | `node_modules/` (shared library, dynamically linked) |
| `@img/colour`                    | MIT               | `node_modules/`                                      |
| `detect-libc`                    | Apache-2.0        | `node_modules/`                                      |
| `semver`                         | ISC               | `node_modules/`                                      |

libvips is LGPL-3.0-or-later. It ships unmodified as a separate shared library that sharp loads
dynamically, which the LGPL permits; its source is available from the libvips project and from
the `@img/sharp-libvips-*` packages. The AWS SDK for JavaScript v3 (Apache-2.0) is provided by
the Lambda runtime and not bundled.

### `cdl-<stage>-migrator` (esbuild bundle; SQL migrations copied next to it)

`packages/db/test/licenses.test.ts` fails when this bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-admin-api` (esbuild bundle)

`packages/admin-api/test/licenses.test.ts` fails when this bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `hono`                           | MIT        | bundled      |
| `@hono/aws-lambda`               | MIT        | bundled      |
| `@hono/zod-openapi`              | MIT        | bundled      |
| `@hono/zod-validator`            | MIT        | bundled      |
| `@asteasolutions/zod-to-openapi` | MIT        | bundled      |
| `zod`                            | MIT        | bundled      |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@xmldom/xmldom`                 | MIT        | bundled      |
| `csv-parse`                      | MIT        | bundled      |
| `csv-stringify`                  | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-metadata-jobs` (esbuild bundle)

The export and re-import jobs (S9, ADR 0027). `packages/metadata-jobs/test/licenses.test.ts`
fails when this bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `fflate`                         | MIT        | bundled      |
| `zod`                            | MIT        | bundled      |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@xmldom/xmldom`                 | MIT        | bundled      |
| `csv-parse`                      | MIT        | bundled      |
| `csv-stringify`                  | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-outbox-relay` (esbuild bundle)

The outbox relay (S11a, ADR 0039). `packages/events/test/licenses.test.ts` fails when this
bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `zod`                            | MIT        | bundled      |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@xmldom/xmldom`                 | MIT        | bundled      |
| `csv-parse`                      | MIT        | bundled      |
| `csv-stringify`                  | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-collection-cascade` (esbuild bundle)

The collection cascade (S11b, ADR 0042): the same packages as the outbox relay.
`packages/events/test/licenses.test.ts` fails when this bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `zod`                            | MIT        | bundled      |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@xmldom/xmldom`                 | MIT        | bundled      |
| `csv-parse`                      | MIT        | bundled      |
| `csv-stringify`                  | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-cache-invalidator` (esbuild bundle)

The CloudFront invalidator (S11b, ADR 0042); it has no database access.
`packages/events/test/licenses.test.ts` fails when this bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `zod`                            | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-content-embedder` (esbuild bundle)

The content embedder (S14a, ADR 0040): it signs its IIIF Function URL requests with
`@smithy/signature-v4`. `packages/events/test/licenses.test.ts` fails when this bundle gains a
package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `@smithy/signature-v4`           | Apache-2.0 | bundled      |
| `@smithy/core`                   | Apache-2.0 | bundled      |
| `@smithy/types`                  | Apache-2.0 | bundled      |
| `zod`                            | MIT        | bundled      |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@xmldom/xmldom`                 | MIT        | bundled      |
| `csv-parse`                      | MIT        | bundled      |
| `csv-stringify`                  | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-public-api` (esbuild bundle)

`packages/public-api/test/licenses.test.ts` fails when this bundle gains a package missing here.

| Package                          | License    | How it ships |
| -------------------------------- | ---------- | ------------ |
| `hono`                           | MIT        | bundled      |
| `@hono/aws-lambda`               | MIT        | bundled      |
| `@hono/zod-openapi`              | MIT        | bundled      |
| `@hono/zod-validator`            | MIT        | bundled      |
| `@asteasolutions/zod-to-openapi` | MIT        | bundled      |
| `zod`                            | MIT        | bundled      |
| `drizzle-orm`                    | Apache-2.0 | bundled      |
| `@xmldom/xmldom`                 | MIT        | bundled      |
| `csv-parse`                      | MIT        | bundled      |
| `csv-stringify`                  | MIT        | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0      | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0      | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0 | bundled      |

### `cdl-<stage>-ingest-validate` (esbuild bundle)

`packages/ingest/test/licenses.test.ts` fails when this bundle gains a package missing here.

| Package                          | License      | How it ships |
| -------------------------------- | ------------ | ------------ |
| `file-type`                      | MIT          | bundled      |
| `strtok3`                        | MIT          | bundled      |
| `token-types`                    | MIT          | bundled      |
| `@tokenizer/inflate`             | MIT          | bundled      |
| `@borewit/text-codec`            | MIT          | bundled      |
| `uint8array-extras`              | MIT          | bundled      |
| `ieee754`                        | BSD-3-Clause | bundled      |
| `debug`                          | MIT          | bundled      |
| `ms`                             | MIT          | bundled      |
| `supports-color`                 | MIT          | bundled      |
| `has-flag`                       | MIT          | bundled      |
| `zod`                            | MIT          | bundled      |
| `drizzle-orm`                    | Apache-2.0   | bundled      |
| `@xmldom/xmldom`                 | MIT          | bundled      |
| `csv-parse`                      | MIT          | bundled      |
| `csv-stringify`                  | MIT          | bundled      |
| `@aws-lambda-powertools/logger`  | MIT-0        | bundled      |
| `@aws-lambda-powertools/commons` | MIT-0        | bundled      |
| `@aws/lambda-invoke-store`       | Apache-2.0   | bundled      |

### `cdl-<stage>-ingest-{batch,mime,digest,exif,master,pyramid,media-collect,pdf-split,pdf-page,pdf-cover,tiff-split,finalize}` (esbuild bundles; the pyramid and pdf-page steps also `node_modules/`)

The IngestBatch step functions (S5b, ADR 0025; the PDF steps S16d, ADR 0034; the TIFF split
and JPEG 2000 decoding S16h, ADR 0037) bundle the same
packages as `cdl-<stage>-ingest-validate` above, plus the ones below;
`packages/ingest/test/licenses.test.ts` fails when any of the bundles gains a package missing
from these two tables.

| Package                          | License           | How it ships                                                      |
| -------------------------------- | ----------------- | ----------------------------------------------------------------- |
| `exifr`                          | MIT               | bundled (`ingest-exif` only)                                      |
| `@hyzyla/pdfium`                 | MIT               | bundled, and its `pdfium.wasm` beside the bundle (`ingest-pdf-*`) |
| PDFium (inside `pdfium.wasm`)    | BSD-3-Clause      | WebAssembly with `PDFIUM-LICENSE.txt` (see the note below)        |
| `sharp`                          | Apache-2.0        | `node_modules/` (`ingest-pyramid`, `ingest-pdf-page`)             |
| `@img/sharp-linux-arm64`         | Apache-2.0        | `node_modules/` (native addon)                                    |
| `@img/sharp-libvips-linux-arm64` | LGPL-3.0-or-later | `node_modules/` (shared library, dynamically linked; see S3 note) |
| `@img/colour`                    | MIT               | `node_modules/`                                                   |
| `detect-libc`                    | Apache-2.0        | `node_modules/`                                                   |
| `semver`                         | ISC               | `node_modules/`                                                   |
| `@cornerstonejs/codec-openjpeg`  | MIT               | `node_modules/` (decode-only loader and WASM, `ingest-pyramid`)   |
| OpenJPEG (inside its WASM)       | BSD-2-Clause      | WebAssembly with `OPENJPEG-LICENSE.txt` (see the note below)      |

PDFium (https://pdfium.googlesource.com/pdfium/) is BSD-3-Clause with parts under Apache-2.0;
`@hyzyla/pdfium` compiles it, with the permissive libraries of its `third_party/` tree (FreeType,
libjpeg-turbo, OpenJPEG, zlib, Little CMS, libpng, AGG), to WebAssembly unmodified. The
package's own `LICENSE.md` covers only its MIT wrapper, so PDFium's licence is vendored as
`packages/ingest/src/process/pdf/PDFIUM-LICENSE` and ships beside `pdfium.wasm` in both PDF
bundles (`PDFIUM-LICENSE.txt`). No GPL or AGPL code is involved (mupdf and poppler were ruled out
for that reason, ADR 0034).

OpenJPEG (https://github.com/uclouvain/openjpeg) is BSD-2-Clause; `@cornerstonejs/codec-openjpeg`
compiles it to WebAssembly with an MIT JavaScript loader and ships no licence file, so both
licences are vendored as `packages/ingest/src/process/jpeg2000/OPENJPEG-LICENSE` and ship beside
the module in the pyramid bundle (`OPENJPEG-LICENSE.txt`). The pyramid step installs only the
package's `package.json`, `dist/openjpegwasm_decode.js` and `dist/openjpegwasm_decode.wasm`: the
loader cannot be bundled as ESM (it reads `__dirname`), so it stays a module of its own (S16h,
ADR 0037).

### `cdl-<stage>-ingest-probe` (esbuild bundle with the AWS SDK)

The probe step (S16b, ADR 0033) calls MediaConvert `Probe`, which is newer than the AWS SDK the
Lambda runtime provides, so this one bundle carries its own copy of the SDK. It bundles the
packages of `cdl-<stage>-ingest-validate` above, plus these (all Apache-2.0, the AWS SDK for
JavaScript v3 and its Smithy runtime, except `bowser`):

| Package                                     | License    | How it ships |
| ------------------------------------------- | ---------- | ------------ |
| `@aws-sdk/client-mediaconvert`              | Apache-2.0 | bundled      |
| `@aws-sdk/client-rds-data`                  | Apache-2.0 | bundled      |
| `@aws-sdk/client-s3`                        | Apache-2.0 | bundled      |
| `@aws-sdk/checksums`                        | Apache-2.0 | bundled      |
| `@aws-sdk/core`                             | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-env`          | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-http`         | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-ini`          | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-login`        | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-node`         | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-process`      | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-sso`          | Apache-2.0 | bundled      |
| `@aws-sdk/credential-provider-web-identity` | Apache-2.0 | bundled      |
| `@aws-sdk/middleware-sdk-s3`                | Apache-2.0 | bundled      |
| `@aws-sdk/nested-clients`                   | Apache-2.0 | bundled      |
| `@aws-sdk/signature-v4-multi-region`        | Apache-2.0 | bundled      |
| `@aws-sdk/token-providers`                  | Apache-2.0 | bundled      |
| `@aws-sdk/xml-builder`                      | Apache-2.0 | bundled      |
| `@smithy/core`                              | Apache-2.0 | bundled      |
| `@smithy/credential-provider-imds`          | Apache-2.0 | bundled      |
| `@smithy/node-http-handler`                 | Apache-2.0 | bundled      |
| `@smithy/signature-v4`                      | Apache-2.0 | bundled      |
| `@smithy/types`                             | Apache-2.0 | bundled      |
| `bowser`                                    | MIT        | bundled      |

### `cdl-<stage>-ui` bucket (the staff UI's Vite browser bundle)

`packages/admin-ui/test/licenses.test.ts` fails when the bundle gains a package missing here or
loses one still listed. The bundle also ships `third-party-licenses.txt` (served at
`/third-party-licenses.txt`) with each package's version, license text and NOTICE files, as
Apache-2.0 and BSD require for redistributed code. `tailwindcss` and `tw-animate-css` are
compiled into the stylesheet (theme variables, preflight and utilities) rather than bundled as
modules; the three `@fontsource-variable` font packages ship their WOFF2 files under the SIL Open
Font License 1.1. hls.js (its light build) is in a chunk only the viewer loads to play video or
audio in browsers without native HLS.

| Package                               | License      |
| ------------------------------------- | ------------ |
| `@base-ui/react`                      | MIT          |
| `@base-ui/utils`                      | MIT          |
| `@dnd-kit/accessibility`              | MIT          |
| `@dnd-kit/core`                       | MIT          |
| `@dnd-kit/sortable`                   | MIT          |
| `@dnd-kit/utilities`                  | MIT          |
| `@floating-ui/core`                   | MIT          |
| `@floating-ui/dom`                    | MIT          |
| `@floating-ui/react-dom`              | MIT          |
| `@floating-ui/utils`                  | MIT          |
| `@fontsource-variable/inter`          | OFL-1.1      |
| `@fontsource-variable/jetbrains-mono` | OFL-1.1      |
| `@fontsource-variable/source-serif-4` | OFL-1.1      |
| `@tanstack/query-core`                | MIT          |
| `@tanstack/react-query`               | MIT          |
| `@xmldom/xmldom`                      | MIT          |
| `class-variance-authority`            | Apache-2.0   |
| `clsx`                                | MIT          |
| `hls.js`                              | Apache-2.0   |
| `lucide-react`                        | ISC          |
| `oauth4webapi`                        | MIT          |
| `openapi-fetch`                       | MIT          |
| `openseadragon`                       | BSD-3-Clause |
| `react`                               | MIT          |
| `react-dom`                           | MIT          |
| `react-router`                        | MIT          |
| `scheduler`                           | MIT          |
| `sonner`                              | MIT          |
| `tailwind-merge`                      | MIT          |
| `tailwindcss`                         | MIT          |
| `tw-animate-css`                      | MIT          |
| `use-sync-external-store`             | MIT          |
| `zod`                                 | MIT          |

### `cdl-<stage>-public-site` bucket (the public site's Vite browser bundle)

`packages/public-ui/test/bundle.test.ts` fails when the bundle gains a package missing here or
loses one still listed (in the repository; a pulled-out copy skips that check). The bundle also
ships `third-party-licenses.txt` (served at `/third-party-licenses.txt`) with each package's
version, license text and NOTICE files. `tailwindcss` and `tw-animate-css` are compiled into the
stylesheet rather than bundled as modules; the three `@fontsource-variable` font packages ship
their WOFF2 files under the SIL Open Font License 1.1. OpenSeadragon is in a chunk only the work
page loads, and hls.js (its light build) in one only a work page that plays video or audio loads
in browsers without native HLS.

| Package                               | License      |
| ------------------------------------- | ------------ |
| `@base-ui/react`                      | MIT          |
| `@base-ui/utils`                      | MIT          |
| `@floating-ui/core`                   | MIT          |
| `@floating-ui/dom`                    | MIT          |
| `@floating-ui/react-dom`              | MIT          |
| `@floating-ui/utils`                  | MIT          |
| `@fontsource-variable/inter`          | OFL-1.1      |
| `@fontsource-variable/jetbrains-mono` | OFL-1.1      |
| `@fontsource-variable/source-serif-4` | OFL-1.1      |
| `@tanstack/query-core`                | MIT          |
| `@tanstack/react-query`               | MIT          |
| `class-variance-authority`            | Apache-2.0   |
| `clsx`                                | MIT          |
| `hls.js`                              | Apache-2.0   |
| `lucide-react`                        | ISC          |
| `openapi-fetch`                       | MIT          |
| `openseadragon`                       | BSD-3-Clause |
| `react`                               | MIT          |
| `react-dom`                           | MIT          |
| `react-router`                        | MIT          |
| `scheduler`                           | MIT          |
| `sonner`                              | MIT          |
| `tailwind-merge`                      | MIT          |
| `tailwindcss`                         | MIT          |
| `tw-animate-css`                      | MIT          |
| `use-sync-external-store`             | MIT          |
| `zod`                                 | MIT          |
