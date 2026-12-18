# 0001. Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (slice S0)
- **Slice:** S0

## Context

The PoC is built by a core team first (S0–S5b) and then by two students over eight weeks (S6–S13),
and is later handed to an implementation partner. Decisions made early (database, auth, licensing) need to survive
those hand-offs together with their reasons, or they get relitigated.

## Decision

We record every significant architecture decision as a short Markdown ADR in `docs/adr/`,
using [0000-template.md](0000-template.md). The approved build plan
(an internal document; see [docs/plan](../plan/README.md)) is the source for the initial set.

## Consequences

- A slice that makes or changes an architectural decision adds or supersedes an ADR in the same
  commit.
- ADRs are immutable once accepted, except for status and superseded-by links.
