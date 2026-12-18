# Vendored: samvera/serverless-iiif Lambda wrapper

The files in this directory are copied from
[samvera/serverless-iiif](https://github.com/samvera/serverless-iiif) `src/*.ts` at commit
`98f20a27a5830e1eb34ef4280cc1f88718513340` (package version 8.0.5) and modified. They stay
under the **Apache License 2.0** ([LICENSE](LICENSE), copied from the upstream repository;
upstream copyright: "Copyright 2019 Northwestern University"). The rest of this repository is
MIT-licensed. See [NOTICE](../../../../NOTICE), [THIRD_PARTY_LICENSES.md](../../../../THIRD_PARTY_LICENSES.md)
and [ADR 0014](../../../../docs/adr/0014-iiif-image-service-behind-cloudfront-oac.md).

| File           | Upstream           | Changes                                                                                                                                                                                                                                                      |
| -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contracts.ts` | `src/contracts.ts` | type-only imports                                                                                                                                                                                                                                            |
| `helpers.ts`   | `src/helpers.ts`   | strict-TypeScript port, no behaviour change                                                                                                                                                                                                                  |
| `resolvers.ts` | `src/resolvers.ts` | pairtree keys instead of `resolverTemplate`; non-UUID ids are a 404; **preflight headers removed** (they let a caller choose the S3 location); S3 errors carry no bucket/key; one S3 client per environment; tile-size env defaults survive missing metadata |
| `streamify.ts` | `src/streamify.ts` | strict-TypeScript port; buffered mode base64-encodes string bodies correctly                                                                                                                                                                                 |
| `index.ts`     | `src/index.ts`     | no preflight; Powertools Logger; error responses without internals; exports `handleRequest` for tests                                                                                                                                                        |

Not copied: `src/utils/create-metadata.ts` (we write the metadata at ingest) and
`src/utils/create-tiled-tiff.ts` (lifted into [`packages/ingest/src/pyramid`](../../../ingest/src/pyramid/README.md) in S5b).

Each file carries a header naming its upstream source and the modifications. When updating from
upstream, diff against the commit above and keep those headers and this table current.
