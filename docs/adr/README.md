# Architecture decision records

One file per decision, numbered in order and never renumbered. Copy
[0000-template.md](0000-template.md) to the next free number, fill it in and add it to the
index below in the same commit as the change it explains. To reverse a decision, write a new
ADR and mark the old one `Superseded by`.

| ADR                                                        | Decision                                                                          | Status   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------- | -------- |
| [0001](0001-record-architecture-decisions.md)              | Record architecture decisions                                                     | Accepted |
| [0002](0002-one-cdk-app-all-serverless.md)                 | One TypeScript CDK app, all serverless                                            | Accepted |
| [0003](0003-aurora-postgresql-system-of-record.md)         | Aurora PostgreSQL Serverless v2 (not DynamoDB) for metadata                       | Accepted |
| [0004](0004-postgres-full-text-search.md)                  | PostgreSQL full-text search and facets, no OpenSearch                             | Accepted |
| [0005](0005-minimal-cognito-auth.md)                       | Minimal Cognito auth from the first admin API slice (D1)                          | Accepted |
| [0006](0006-reuse-of-nul-code.md)                          | Copy only package-declared Apache/MIT NUL code (D2)                               | Accepted |
| [0007](0007-mit-repository-license.md)                     | MIT license for this repository (D3)                                              | Accepted |
| [0008](0008-core-team-builds-reference-core.md)            | Core team builds S0–S5b; students take S6–S13 (D4)                                | Accepted |
| [0009](0009-shared-sandbox-account-guardrails.md)          | Guardrails for the shared sandbox account                                         | Accepted |
| [0010](0010-mods-profile-in-zod.md)                        | Author the MODS profile in zod and emit its JSON Schema                           | Accepted |
| [0011](0011-edtf-levels-0-and-1.md)                        | Support EDTF levels 0 and 1 with an in-repo parser                                | Accepted |
| [0012](0012-csv-column-mapping.md)                         | Map CSV columns 1:1 to profile paths                                              | Accepted |
| [0013](0013-mods-xml-import-and-export.md)                 | MODS XML: deterministic export, lossy-with-warnings XXE-safe import               | Accepted |
| [0014](0014-iiif-image-service-behind-cloudfront-oac.md)   | Vendored serverless-iiif Lambda behind CloudFront OAC                             | Accepted |
| [0015](0015-pairtree-keys-for-file-set-objects.md)         | Pairtree S3 keys for file-set objects                                             | Accepted |
| [0016](0016-stage-buckets-and-their-stacks.md)             | Stage buckets: one construct; data buckets in Data, UI bucket in Edge             | Accepted |
| [0017](0017-schema-and-migrations.md)                      | Drizzle schema, forward-only SQL migrations via a CDK Trigger                     | Accepted |
| [0018](0018-aurora-cluster-configuration.md)               | Aurora cluster: pinned 17.9, Data API only, no secret rotation                    | Accepted |
| [0019](0019-admin-api-routes-auth-and-http-conventions.md) | Admin API: routes from the OpenAPI, Cognito access tokens checked twice           | Accepted |
| [0020](0020-work-write-path.md)                            | Write path: one transaction with revision, SQL doc rebuild and outbox             | Accepted |
| [0021](0021-public-api-search-and-reads.md)                | Public API: anonymous search and reads behind a SearchPort, CloudFront            | Accepted |
| [0022](0022-iiif-presentation-3.md)                        | IIIF Presentation 3 manifests and collections on the forwarded host               | Accepted |
| [0023](0023-batch-ingest-sheet-uploads-and-validation.md)  | Batch ingest: one row per file, presigned uploads, async validation               | Accepted |
| [0024](0024-staff-ui-hosting-and-sign-in.md)               | Staff UI: one Vite build on CloudFront, PKCE through managed login                | Accepted |
| [0025](0025-batch-processing-workflow.md)                  | Batch processing: approval starts IngestBatch, idempotent steps                   | Accepted |
| [0026](0026-pyramid-step-within-3008-mb.md)                | Pyramid step: stream through /tmp in 3008 MB, refuse inputs over 400 MP           | Accepted |
| [0027](0027-metadata-exports-and-csv-re-import.md)         | Metadata exports and CSV re-import: async jobs, all-or-nothing imports            | Accepted |
| [0028](0028-batch-screens-and-browser-uploads.md)          | Batch, export and import screens; browser uploads straight to S3                  | Accepted |
| [0029](0029-rename-to-cloud-digital-library.md)            | Rename to Cloud Digital Library (`cdl`); deployment target in one file            | Accepted |
| [0030](0030-staff-ui-on-shadcn-base-ui-and-tailwind.md)    | Staff UI on shadcn/ui (Base UI) and Tailwind, off Cloudscape by slices            | Accepted |
| [0031](0031-standalone-public-site.md)                     | Public site: standalone package and stack, wired to the API by URL only           | Accepted |
| [0032](0032-media-delivery-and-buckets.md)                 | Media kinds; a `media` bucket in Data, public at `/media/*`                       | Accepted |
| [0033](0033-video-and-audio-ingest-with-mediaconvert.md)   | Video and audio: MediaConvert Probe and a `.sync` job to HLS, posters             | Accepted |
| [0034](0034-pdf-pages.md)                                  | PDF pages: PDFium WASM, one page per invocation in a nested map                   | Accepted |
| [0035](0035-av-canvases-and-players.md)                    | Video and audio canvases; the native player with lazy hls.js                      | Accepted |
| [0036](0036-pdf-page-text.md)                              | PDF page text: its text layer, else Textract DetectDocumentText                   | Accepted |
| [0037](0037-more-image-formats.md)                         | More image formats: JPEG 2000 (OpenJPEG WASM), multi-page TIFF pages              | Accepted |
| [0038](0038-local-deployment-target.md)                    | The deployment target in a gitignored `cdl.local.json`, not the repo              | Accepted |
| [0039](0039-outbox-relay.md)                               | Relay the outbox to the stage bus on commit nudges and a daily sweep              | Accepted |
| [0040](0040-content-embeddings.md)                         | Embed content images with Nova Multimodal Embeddings into pgvector                | Accepted |
| [0041](0041-search-with-image-results.md)                  | Search with image results: keyword and image matches fused by rank                | Accepted |
| [0042](0042-collection-cascade-and-cache-invalidation.md)  | Collection cascade to member documents; CloudFront invalidation                   | Accepted |
| [0043](0043-image-search-plans.md)                         | Image search builds its filters as literals so HNSW is used; ef 200               | Accepted |
| [0044](0044-bulk-publication-and-membership.md)            | Bulk publication and membership, paged; completion options at approval            | Accepted |
| [0045](0045-image-search-ef-search-800.md)                 | Image search with ef_search 800; its plan re-checked at each size                 | Accepted |
| [0046](0046-browse-facets-and-typing-searches.md)          | Browse counts ahead of time; as-you-type searches without facets                  | Accepted |
| [0047](0047-iiif-best-fit-and-demo-aurora-floor.md)        | Image service fits `!w,h` without upscaling; demo Aurora floor 16 ACU             | Accepted |
| [0048](0048-image-search-pinned-to-index.md)               | Image search pinned to the HNSW index (no sequential scans)                       | Accepted |
| [0049](0049-transcript-search-and-moments.md)              | Search matches what is said in video and audio; moments open the player           | Accepted |
| [0050](0050-transcript-floor-and-moment-anchors.md)        | Transcript floor 0.50; moments open where the query's words are said              | Accepted |
| [0051](0051-query-model-and-analyzer.md)                   | One query model and one analyzer for every list search reads                      | Accepted |
| [0052](0052-keyword-first-fusion-policy.md)                | Keyword matches first and counted; image and meaning matches in a band            | Accepted |
| [0053](0053-whole-words-and-suggestions.md)                | Search matches whole words; headings are suggested while typing                   | Accepted |
| [0054](0054-facets-v2.md)                                  | Facets v2: Place and Type, values grouped by spelling, a "more" dialog            | Accepted |
| [0055](0055-suggestion-check-pinned-to-gin.md)             | Suggestions at 500k: check via facet GIN indexes; refresh writes a diff           | Accepted |
| [0056](0056-sample-sheets-and-fix-it-checks.md)            | Sample ingest sheets in the staff UI; validator messages say the fix              | Accepted |
| [0057](0057-privacy-checks-before-push-and-in-ci.md)       | Private details checked in commit messages and new commits, before push and in CI | Accepted |

The build plan these decisions come from is described in [docs/plan](../plan/README.md).
