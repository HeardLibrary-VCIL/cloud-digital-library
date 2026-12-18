# 0005. Minimal Cognito auth from the first admin API slice (D1)

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (board round 1, decision D1)
- **Slice:** S4

## Context

PoC v2 left authentication out of student scope (for the implementation partner, later). The Admin API writes,
deletes and mints presigned upload URLs; leaving it anonymous is not acceptable even in a
sandbox account.

## Decision

S4 adds a minimal **Amazon Cognito user pool** per stage, with no federation:

- groups `admin`, `editor`, `viewer` (viewer < editor < admin);
- an HTTP API **JWT authorizer on every admin route**, plus a handler-level group check;
- the admin UI signs in with the authorization-code flow and **PKCE**.

The implementation partner later adds Entra ID as an identity provider of the same pool.

## Consequences

- About 1–2 days of extra work inside S4; $0 below 10k monthly active users.
- Integration tests create users with `AdminCreateUser` on the `test` pool only.
- This changes the 10/7 "auth out of student scope" line; the implementation partner needs to know.
