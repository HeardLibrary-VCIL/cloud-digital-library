# 0019. Admin API: one Hono Lambda, HTTP API routes from the committed OpenAPI, Cognito access tokens checked twice

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §6.2, §6.4, §6.6, §6.10; decision D1; slice S4)
- **Slice:** S4

## Context

The plan fixes the tools (Hono with `@hono/zod-openapi` on one Lambda per API surface, HTTP
APIs, a Cognito user pool with `admin/editor/viewer` groups, a JWT authorizer on every admin
route plus a handler-level group check, RFC 9457 errors, ETag/If-Match, cursors, `503 +
Retry-After` while Aurora resumes, committed `openapi/admin.json`) but leaves open how routes
reach API Gateway, which token the API accepts, what each group may do, how the pool and its
client are configured before the UI exists, and the exact HTTP conventions.

## Decision

**Routes.** `packages/admin-api` is one Hono app for everything under `/api/admin/v1` (the same
path behind CloudFront later, so no rewriting). `npm run emit-openapi -w @cdl/admin-api` writes
`openapi/admin.json` (OpenAPI 3.1); a unit test fails while it is stale. The Api stack
(`Cdl-<stage>-Api`, stateless) reads that file and, through the `HttpApiWithAuth` construct,
creates **one HTTP API route per operation**, each with the Cognito JWT authorizer, all integrated with the `admin-api`
function (payload v2, one invoke permission for the API). There is no `$default` or `{proxy+}`
route: unknown paths get API Gateway's 404 without invoking the Lambda, and a CDK test checks
that the routes equal the document's operations and that every one carries the authorizer.

**Tokens and roles.** The authorizer validates issuer (the stage pool) and audience (the admin
UI client). The handler then reads the verified claims from the event and accepts only
**access tokens** (`token_use: access`; ID tokens carry the same audience but are refused with
401), parses `cognito:groups` (HTTP API flattens it to `[a b]`) and checks the operation's
minimum role, `viewer < editor < admin`, as route middleware that runs before validation:

| Operations                                                                 | Minimum role       |
| -------------------------------------------------------------------------- | ------------------ |
| `GET /me`                                                                  | any signed-in user |
| `GET` profile, coded terms, collections, works, revisions                  | viewer             |
| `POST`/`PATCH` collections and works; `PUT`/`DELETE` collection membership | editor             |
| `DELETE` collections and works                                             | admin              |

Each operation records its minimum role as `x-cdl-minimum-role` in the document, generated
from the same call that installs the middleware, so the document and the code cannot disagree.
A directly invoked function (no authorizer claims) answers 401.

**User pool** (in the stateful Data stack, `cdl-<stage>-users`): Essentials plan, no self
sign-up (admins create users), sign-in with username or email (usernames are the
human-readable audit identity), password policy 12+ characters with all classes, optional TOTP
MFA, email-only recovery, deletion protection and RETAIN on demo. One public client
(`cdl-<stage>-admin-ui`, no secret, SRP) with 1 h access tokens and 7-day refresh tokens.
OAuth (authorization code + PKCE), a Cognito domain and the CloudFront callback URL arrive with
the UI in S8, so the client has OAuth disabled until then. Outside demo the client also allows
`ADMIN_USER_PASSWORD_AUTH`, which only IAM principals can call, so integration tests mint
tokens for throwaway users they create in that stage's pool and delete afterwards. cdk-nag
COG2 (MFA required) and COG8 (Plus plan) are acknowledged: Entra ID federation (the implementation partner) will
enforce MFA at the identity provider, and threat protection is a per-user cost.

**HTTP conventions.**

- Errors are `application/problem+json` with `type` `urn:cdl:problem:<kind>`; validation
  failures (400) list `errors[]` with `in` (`body`/`path`/`query`/`header`) and an RFC 6901
  `pointer`.
- `ETag` is the strong tag `"<version>"`. PATCH and DELETE require `If-Match`: 428 without it,
  412 (with the current `ETag`) when it is stale, weak or unparseable.
- Lists are keyset-paginated (`limit` 1–100, opaque `cursor`, `nextCursor: null` on the last
  page); a forged cursor is a 400.
- The Data API client retries `DatabaseResumingException` for at most 20 s inside the 29 s
  function timeout; after that the API answers 503 with `Retry-After: 15`.
- Bodies are capped at 1 MiB (413). The stage is throttled at 20 rps (burst 40) and writes
  JSON access logs to `/cdl-<stage>/api/admin-api`. The throttle is per stage
  (`StageConfig.adminApiThrottle`): since 2026-11-04 `demo` takes 60 rps (burst 120) for the
  load test's ~40 rps clients.
- The MODS record schema is `@cdl/domain`'s zod schema for validation; in the document its
  component is the profile's own JSON Schema (`GET /profile`), because the zod-to-OpenAPI
  converter renders exact-optional properties as required.

## Alternatives considered

- **One `ANY /api/admin/v1/{proxy+}` route** — simpler CDK, but every unknown path would invoke
  the Lambda, and nothing would tie the deployed routes to the document.
- **REST API with a Cognito user pool authorizer** — more features than needed (usage plans,
  request validation) at 3.5× the price per request; the plan chose HTTP APIs.
- **A Lambda authorizer for group checks** — an extra function and cold start per request;
  the check is a few lines in the handler, and the JWT authorizer already rejects bad tokens.
- **ID tokens** — they carry the user's email and other attributes, are meant for the client,
  and have no `scope`; access tokens are the OAuth-correct bearer.
- **Email as the username** — mutable, and access tokens would carry only the `sub` UUID as
  `username`, making audit columns unreadable.
- **OAuth settings now with placeholder callbacks** — CDK's default enables the implicit grant
  and `https://example.com`; explicit placeholders would ship configuration nobody uses.

## Consequences

- Adding an operation is: route in `packages/admin-api`, `npm run emit-openapi`, deploy. The
  CDK test and the stale-document test fail until both happen.
- S8 adds the UI's OAuth configuration to the existing client and the `/api/admin/*` CloudFront
  behaviour (same origin, no CORS); S5a adds the batch routes with the same middleware.
- Users without a group can sign in but only call `/me`.
- Revisit the token choice if machine clients appear (client-credentials flow with resource
  server scopes would then be checked as `authorizationScopes`).
