# Lifted: samvera/serverless-iiif pyramid builder

`create-tiled-tiff.ts` is lifted from
[samvera/serverless-iiif](https://github.com/samvera/serverless-iiif)
`src/utils/create-tiled-tiff.ts` at commit `98f20a27a5830e1eb34ef4280cc1f88718513340` (package
version 8.0.5) and modified. It stays under the **Apache License 2.0** ([LICENSE](LICENSE), copied
from the upstream repository; upstream copyright: "Copyright 2019 Northwestern University"). The
rest of this repository is MIT-licensed. See [NOTICE](../../../../NOTICE),
[THIRD_PARTY_LICENSES.md](../../../../THIRD_PARTY_LICENSES.md),
[ADR 0025](../../../../docs/adr/0025-batch-processing-workflow.md) and
[ADR 0026](../../../../docs/adr/0026-pyramid-step-within-3008-mb.md).

| Kept from upstream                                                                                                                                                                                                                                | Changed                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| sharp options (`sequentialRead`, `unlimited`, no pixel limit), `removeAlpha`, resize inside 15,000 px without enlarging, `rotate()` (EXIF orientation), tiled JPEG pyramid TIFF at quality 75 with 256 px tiles; the `iiif-*` geometry it derives | local files in and out (the step streams them through /tmp) instead of an S3 stream into an in-memory buffer (`concat-stream`); geometry returned, not uploaded; an input pixel guard; 8-bit sRGB or grey output for 16-bit and CMYK inputs; sharp's cache off; errors classified; no CLI or credential code |

The S3 transfers live in `../process/pyramid.ts` (MIT, our code). When updating from upstream,
diff against the commit above and keep the file header and this table current.
