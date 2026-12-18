# 0007. MIT license for this repository (D3)

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (board round 1, decision D3; the core team had recommended Apache-2.0)

## Context

The repository needs a license before any code is shared with CU, the students or the implementation partner.
Some code we plan to vendor is Apache-2.0.

## Decision

The repository is licensed under the **MIT License** ([LICENSE](../../LICENSE)). Vendored
Apache-2.0 code (the serverless-iiif wrapper in `packages/iiif-image`, the tiled-TIFF code in
`packages/ingest`) keeps its own `LICENSE` file and headers, with attribution in
[NOTICE](../../NOTICE) and [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md).

## Alternatives considered

- **Apache-2.0** — matches the vendored code and adds an explicit patent grant; not chosen.

## Consequences

- Apache-2.0 files may sit inside the MIT project as long as their license terms, notices and
  modification statements travel with those files.
- The copyright line reads "Cloud Digital Library contributors"; change it if CU or the
  university requires a specific legal entity.
