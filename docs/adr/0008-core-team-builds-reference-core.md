# 0008. Core team builds S0–S5b as a tested reference core; students take S6–S13 (D4)

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (board round 1, decision D4)

## Context

Two students have about eight weeks. The foundations (toolchain, account guard, data layer,
domain library, storage and IIIF, authenticated admin API, ingest) set the conventions every
later slice follows, and they are on the critical path to the 11/6 demo.

## Decision

The core team builds slices **S0 through S5b** (plan §6.13) as a tested reference core. Students
take **S6–S13** (and the stretch slices) from week 2, using the slice cards in the build plan as
their backlog.

## Consequences

- S0's conventions (stages, naming, tags, cdk-nag, assertion tests, `verify`, guarded deploy)
  are the template for every later slice.
- Each slice is one task with its own tests and done-when criteria, deployable on its own.
