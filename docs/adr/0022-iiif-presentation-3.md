# 0022. Build IIIF Presentation 3 manifests and collections in the Public API, on the forwarded host

- **Status:** Accepted
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §4, §6.1, §6.6–§6.8; slice S7)
- **Slice:** S7

## Context

The plan asks for `GET /api/v1/iiif/manifests/{workId}` and `GET /api/v1/iiif/collections/{id}`
with ranked canvases, the image service, thumbnails, paged works, rights and MODS metadata,
cached 5 minutes at the edge, and done-when snapshots, IIIF's presentation validator and a
Mirador smoke test. It names a pitfall: ids must be absolute URLs on the public (CloudFront)
host, but the API cannot know the distribution's domain from CDK, because the distribution has
the API as an origin (a cycle). It suggests porting dc-api-v2's builders onto
`@iiif/presentation-3` types. It leaves open which file sets become canvases, what a manifest
holds when a work has no images, the metadata mapping, how rights are expressed, how large
collections are handled and how the forwarded host reaches the API.

## Decision

**Routes and visibility.** Both routes live in the existing Public API app and document
(`openapi/public.json`), anonymous, with the visibility of ADR 0021: only published, public
works and collections; everything else is the same 404. One SQL statement per manifest
(`getIiifManifestSource` in `@cdl/db`) reads the document, the work's displayable file sets,
its fresh public collections and the labels of the coded terms it uses.

**Canvases.** One canvas per access file set (role `A`) with `status = 'complete'`, a pyramid
key and a positive width and height, ordered by `rank` (then id), labelled with the file set
label or its position. Presentation 3 requires at least one canvas, so a public work without
one has no manifest (404) and is left out of IIIF collections; manifests appear as soon as
ingest (S5b) completes a file set. Each canvas is painted by `…/iiif/3/{fileSetId}/full/max/0/default.jpg`
with an `ImageService3` (`level2`) service, the S3 image service on the same host.

**Thumbnails.** The representative file set if it is a canvas, else the first canvas, at
`!300,300`; images no larger than 300 px use `max`, because level 2 servers do not upscale
without `^`. Collections take their representative work's thumbnail; each member reference
carries its own.

**Descriptive properties.** `label` is the display title (`mods_display_title`'s format),
`summary` the abstracts, `navDate` 1 January of the first year, `behavior` the work's
`behavior` (`paged`, `individuals`, `continuous`). `metadata` has English labels and `none`
values in a fixed order: alternative titles, names with relator labels from `coded_terms`,
dates (EDTF as catalogued), publisher, place, edition, type, genre, subjects, places, languages
(English names from ICU, which knows the ISO 639-2/B codes), extent, form, physical description,
notes, host item, location, identifiers (accession number first), collections, rights and
access conditions. `rights` is the first use-and-reproduction rights URI, in the `http` form
both vocabularies publish (IIIF and its validator require it); `requiredStatement` ("Rights")
carries the use-and-reproduction statements, else the rights label. A value that would read as
HTML (starts with `<`, ends with `>`) is escaped and wrapped in `<span>`, so catalog text never
becomes markup in a viewer. `seeAlso` links the Public API JSON record, `partOf` the work's
public IIIF collections.

**Plain typed JSON from zod.** The resources are zod schemas in
`packages/public-api/src/iiif/schemas.ts`: the builders are typed by them and the OpenAPI
document describes them, like every other response (ADR 0010, ADR 0019). They model what we
emit, not the whole specification, so `@iiif/presentation-3` is not needed. The builders are
written from the specification; dc-api-v2 was a reference only.

**Base URL from the forwarded host.** A new CloudFront behaviour `/api/v1/iiif/*` (listed
before `/api/v1/*`, same HTTP API origin, origin request policy and CORS headers) runs S3's
viewer-request function, which overwrites `X-Forwarded-Host` with the viewer's `Host`. The
handler builds every id on `https://<X-Forwarded-Host>` when it is a well-formed host name, else
on the request's own host (direct calls to the HTTP API). Its cache policy keys on
`X-Forwarded-Host` only (no query strings) and honours the API's `Cache-Control: public,
max-age=300` (5 minutes default and maximum; 404s keep 60 s). The `/api/v1/*` behaviour is
unchanged. Responses use `application/ld+json;profile="http://iiif.io/api/presentation/3/context.json"`.

**Large collections.** The handler reads members in keyset pages of 1,000 (position, then work
id; well under the Data API's 1 MiB) and lists at most 10,000 manifests per collection.

**Conformance.** Unit tests (PGlite through the Hono app, contract-checked against the OpenAPI
document) and file snapshots of a fixed manifest and collection run in `verify`. The
integration tests fetch a run-scoped manifest and collection through CloudFront, run IIIF's
official presentation validator on them (`scripts/presentation-validator.sh`: the
`IIIF/presentation-validator` CLI at a pinned commit, not on PyPI, in a private virtualenv;
its CLI exits 0 on failure, so the script reads the report's `okay`), and open the manifest in
Mirador 4.2.6 (a local harness page, script pinned by SRI) in headless Chrome, requiring the
manifest, `info.json`, deep-zoom tiles and thumbnails to load.

## Alternatives considered

- **The CloudFront domain as a Lambda environment variable** — a CDK cycle (Edge depends on
  Api); a second deploy step or an SSM parameter would work but adds ordering to every deploy.
- **The forward-host function on all of `/api/v1/*`** — simpler, but changes S6's behaviour
  and cache key for routes that build no URLs; S10 (OAI `baseURL`) can opt in the same way.
- **Relative ids** — not allowed: IIIF ids must be absolute URIs.
- **An empty manifest for works without images** — invalid Presentation 3 (no canvases).
- **`@iiif/presentation-3` types or `iiif-builder`** — a second model next to zod; the
  OpenAPI document could not describe the responses.
- **Vendoring the validator's JSON Schema for `verify`** — the repository declares no license,
  so it is run as a tool, not copied (ADR 0006).

## Consequences

- Manifests are at most 5 minutes stale after an edit until S11 invalidates
  `/api/v1/iiif/manifests/{id}` and `/api/v1/iiif/collections/{id}` through the outbox.
- Ingest (S5b) must leave displayable file sets as `role = 'A'`, `status = 'complete'`, with
  `pyramid_key`, `width` and `height`; the public UI (S17) and the admin viewer (S8) can load
  these manifests directly.
- Audio, video and PDFs (S16) need their own canvas bodies; the canvas query is the single
  place that picks images.
- Collections beyond 10,000 works would need nested collections; revisit with real CU data.
