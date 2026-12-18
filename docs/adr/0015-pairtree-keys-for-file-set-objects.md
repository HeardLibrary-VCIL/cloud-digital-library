# 0015. Pairtree S3 keys for file-set objects

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §4, §6.1; slice S3)
- **Slice:** S3

## Context

The IIIF image identifier is the file set's id (a UUID; the database mints uuidv7). The IIIF
Lambda must turn it into an S3 key without a database call, which would wake Aurora on every
tile. The plan calls for "pairtree keys" in `masters` and `derivatives` but does not fix the
layout. Meadow (spec only, ADR 0006) uses a four-level pairtree of the UUID for derivatives and
a full pairtree with a `-pyramid.tif` suffix for pyramids.

## Decision

- A file set's objects live under `<prefix>/<aa>/<bb>/<cc>/<dd>/<uuid><suffix>`, where
  `aa…dd` are the first eight hex digits of the UUID. Pyramids:
  `pyramids/6b/dd/9d/3a/6bdd9d3a-6507-41f9-84b2-71d49713cf6f.tif` in the derivatives bucket.
- Only canonical lowercase hyphenated UUIDs are accepted; anything else is rejected before a key
  is built, which also rules out traversal or injection through the IIIF identifier.
- The helpers live in `packages/iiif-image/src/pairtree.ts` (`pairtreePath`, `pyramidKey`) and
  are exported as `@cdl/iiif-image/pairtree`, so ingest (S5b) writes exactly the keys the IIIF
  Lambda reads. Pyramid TIFFs carry `iiif-width`, `iiif-height`, `iiif-pages` and
  `iiif-tilesize` object metadata (`@cdl/iiif-image/pyramid-metadata`), so `info.json` needs one
  HeadObject and no TIFF parse.

## Alternatives considered

- **Flat `<uuid>.tif` keys** (serverless-iiif's default `%s.tif`) — works, but listing or
  browsing a bucket with a million objects in one prefix is unwieldy for staff and tools.
- **Meadow's full pairtree** (16 levels, odd segments like `-6/9a/6-`) — deeper than needed and
  harder to read; nothing here has to be compatible with Meadow's buckets.
- **Look the key up in the database** — wakes Aurora (ADR 0003) on tile traffic.

## Consequences

- uuidv7 ids start with a timestamp, so new objects cluster under a few top-level prefixes.
  S3 scales request rates per prefix automatically, so this costs nothing at CU's scale.
- Changing the layout later means copying objects; the helpers are the single place to change.
