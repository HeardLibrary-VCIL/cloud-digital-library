# 0006. Copy only package-declared Apache-2.0/MIT code from NUL repositories (D2)

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (board round 1, decision D2)

## Context

PoC v2 assumed the Northwestern University Libraries (NUL) code is "all MIT or Apache-2.0".
Checking repository files, `package.json` fields and the GitHub API showed that **no NUL
repository has a repository-level license** (meadow, dc-api-v2, dc-nextjs, treetop-discovery,
iiif-server-terraform). Some packages declare one in `package.json` (Meadow lambdas
Apache-2.0, `dc-api-v2/api` MIT). samvera/serverless-iiif has a repository `LICENSE`
(Apache-2.0). Evidence: build plan §3 and §6.7.

## Decision

- We copy only code whose covering `package.json` (or repository `LICENSE`) declares
  **Apache-2.0 or MIT**, and record each copy with attribution in [NOTICE](../../NOTICE) and
  [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md).
- Where serverless-iiif offers an equivalent, we prefer it (clean repository license).
- Meadow's Elixir application is a **specification only**; treetop-discovery and dc-nextjs are
  **reference only**. Meadow's mime/EXIF/digest Lambdas are rewritten in TypeScript.
- We ask NUL to confirm the licenses or add `LICENSE` files.

## Consequences

- The lifted surface stays small: the serverless-iiif wrapper (S3), its tiled-TIFF code (S5b)
  and the dc-api-v2 OAI-PMH scaffolding (S10).
- If NUL answers that the package declarations do not apply, the dc-api-v2 OAI scaffolding is
  rewritten from the OAI-PMH specification instead.
