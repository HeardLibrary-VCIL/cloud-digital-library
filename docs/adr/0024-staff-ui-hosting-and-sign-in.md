# 0024. Staff UI: one Vite build on the stage's CloudFront, signed in with PKCE through managed login

- **Status:** Accepted; the Cloudscape UI kit is superseded by [0030](0030-staff-ui-on-shadcn-base-ui-and-tailwind.md)
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §4, §6.1, §6.6, §6.10, §6.13; decision D1; slice S8)
- **Slice:** S8

## Context

The plan fixes the stack of the staff UI (React + Vite + TypeScript, Cloudscape, TanStack Query,
`openapi-fetch`, Mirador or Clover), its hosting (S3 + CloudFront inside the CDK app, not
Amplify Hosting), its sign-in (Cognito, authorization code with PKCE, D1) and its screens (works
list and search, a profile-driven work editor with Structure reorder and a viewer, collections).
S4 left the client's OAuth settings, the Cognito domain and the CloudFront `/api/admin/*`
behaviour to this slice (ADR 0019). Open were: how the build reaches the bucket without Docker,
how one build knows its stage, how the client learns the distribution's callback URL (the client
lives in the Data stack, which deploys before the distribution, and the Api stack's JWT
authorizer needs the client id), where tokens live, which viewer to use before IIIF
Presentation manifests cover only public works (S7), and which API calls the editor needs
beyond S4's.

## Decision

**Build and hosting.** `packages/admin-ui` is a Vite app. The Edge stack's `AdminUiSite`
construct runs `vite build` at synth time through CDK local bundling (no Docker) and deploys it
into the stage's `ui` bucket with two `BucketDeployment`s: hashed `assets/*` first
(`public, max-age=31536000, immutable`), then the root files (`no-cache`) and a CloudFront
invalidation of `/*`; stale assets are pruned. Its role may write only its own log group, like
`CdlFunction`. One build serves every stage: the stage values (pool, client, Cognito domain)
come from `/config.json`, written by the deployment from stack outputs. A viewer-request
CloudFront Function serves `/index.html` for paths without a file extension, so the SPA owns
its routes while the API and IIIF behaviours keep their own 403/404 answers.

**Same origin.** `/api/admin/*` goes to the Admin HTTP API's default endpoint (HTTPS only,
`CachingDisabled`, `AllViewerExceptHostHeader`, so `Authorization` and `If-Match` arrive), and
`/iiif/*` to the image service (ADR 0014). The UI needs no CORS. The UI responses carry a strict
Content-Security-Policy: everything from `'self'`, no inline scripts, no eval (zod runs
`jitless`), no inline styles except the one `<style>` OpenSeadragon injects (allowed by its
SHA-256, which a test recomputes from the installed package), and only the stage's Cognito
domain for `connect-src` and `form-action`; plus the existing HSTS, `nosniff`, `DENY` framing
and referrer policy.

**Sign-in.** Managed login (version 2, Cognito's default branding) on the Cognito domain
`cdl-<stage>-<account>` (Data stack). The UI runs the authorization-code flow with PKCE
(S256), `state` and `nonce` through `oauth4webapi` (scopes `openid email profile`), and sends
the **access token** as the Admin API bearer (ADR 0019). The access token lives in memory only;
the refresh token in `sessionStorage`, so a reload keeps the session and closing the tab ends
it. The UI refreshes a minute before expiry, treats a 401 as "sign in again", returns only to
same-origin paths after sign-in, and on sign-out revokes the refresh token and ends the
managed-login session (`/logout`). Callback `/auth/callback`, sign-out landing `/signed-out`;
dev stages also accept `http://localhost:5173` for `npm run dev -w @cdl/admin-ui`, which
proxies `/config.json`, `/api` and `/iiif` to the stage (`CDL_UI_PROXY`).

**The client's OAuth settings come from the Edge stack.** The Data stack keeps creating the
client (OAuth off), so the Api stack's authorizer can name it. The Edge stack, which knows the
distribution's domain, owns a custom resource (`Custom::UserPoolClientOAuth`, a `CdlFunction`
allowed `DescribeUserPoolClient`/`UpdateUserPoolClient` on the stage pool only) that reads the
client back and updates only its OAuth fields: code flow, scopes, `COGNITO` (plus any identity
provider already present, e.g. Entra ID later), callback and sign-out URLs. A fingerprint of the
Data stack's client definition is one of its properties, so when a deploy rewrites the client
(which resets OAuth), the Edge stack of the same deploy applies the settings again. Deleting the
Edge stack turns OAuth off again.

**Screens.** Works (server-side keyword search, keyset pages), create work, the work editor
with tabs About, Structure, Viewer, Collections and History, collections and collection editor
with members. The About form is rendered from the profile's JSON Schema (`GET /profile`) and
validated with `@cdl/domain`'s own `validateRecord` (the API's validator, imported from
`@cdl/domain/profile`), so it reports exactly the API's errors before saving; API validation
pointers map to the same fields. A few fields get better widgets (text areas; relator codes,
rights statements and licenses from `GET /coded-terms`). The About tab also publishes and unpublishes the work (`published`, which S6 added to
`PATCH /works/{id}`). Writes send `If-Match`; a 412 explains
that someone else saved and offers a reload. Buttons follow the caller's group (viewer reads,
editor writes, admin deletes). Structure reorders with move-up/down buttons and saves the order
as one work edit. The viewer is OpenSeadragon (the deep-zoom engine inside Mirador and Clover)
on each access file set's `info.json`. S7's manifests are public-only (Public API), while staff
view private and unpublished works too, so the staff viewer stays on the Image API until the
Admin API serves its own manifests.

**Admin API additions (no migration).** `GET /works?q=&f.collection=` (keywords against the
work's search document, or an accession-number prefix; collection members), `GET
/works/{id}/file-sets`, `PUT /works/{id}/file-sets/order` (If-Match on the work; a work write
with revision, document rebuild and outbox event, ADR 0020) and `GET /works/{id}/collections`.
The plan's `POST /works/{id}/file-sets:reorder` became a sub-resource because Hono reads
`:reorder` as a path parameter, so that route would match any `file-sets…` suffix.

**Client and licenses.** `src/api/schema.d.ts` is generated by `openapi-typescript` from the
committed `openapi/admin.json` (`npm run generate-api-types -w @cdl/admin-ui`; a test fails
while it is stale). The bundle ships `third-party-licenses.txt` with the license text of every
bundled package; THIRD_PARTY_LICENSES.md lists them and a test fails on a new one.

## Alternatives considered

- **Amplify Hosting** — the plan rejected it (no Git remote).
- **Create the client, or the routes and authorizer, after the Edge stack** — the Api stack's
  authorizer needs the client id and the Edge stack needs the API's endpoint: a dependency
  cycle, or moving S4's routes into a new stack that S6 would have to follow.
- **Callback URL placeholders in the Data stack** — no URL known there would work, and a
  localhost entry on test and demo would be a needless redirect target.
- **Cross-origin API calls with CORS** — a second origin in the CSP and preflights on every
  write; the plan routes `/api/admin/*` through the same distribution.
- **SPA fallback through CloudFront error responses (403/404 → `/index.html`)** — applies to
  every behaviour, so API and IIIF 404s would turn into the UI page.
- **Amplify Auth or `amazon-cognito-identity-js`** — larger, with their own token storage
  (`localStorage` by default); the flow is a few standard calls.
- **Tokens in `localStorage`** — readable by any script for as long as the browser keeps it;
  `sessionStorage` limits a stolen refresh token to the tab, and the CSP blocks inline scripts.
- **Mirador or Clover** — both expect IIIF Presentation manifests; S7 serves them for public
  works only, and staff edit private and unpublished ones.
- **Drag-and-drop reordering** — not keyboard accessible without extra work; buttons are.
- **A second validator (Ajv) in the browser** — would disagree with the API on EDTF dates and
  other refinements the JSON Schema cannot express.

## Consequences

- One `npm run deploy` updates everything in order. Deploying the Data stack alone after a
  change to the client leaves sign-in off until the Edge stack is deployed; CloudFormation drift
  detection reports the client's OAuth fields as drifted, by design.
- A synth runs `vite build` (about a second), so `verify`, `deploy` and `cdk synth` need the UI
  to build; CDK tests skip bundling.
- S9 adds the batch screens to the same app; S10 adds `/oai` next to `/api/admin/*`,
  `/api/v1/*` and `/api/v1/iiif/*`. Staff manifests (Admin API) would let Mirador or Clover
  replace the viewer. Federation (Entra ID, by the implementation partner) adds an identity provider that the custom
  resource keeps.
- The staff UI is English-only and desktop-first (Cloudscape is responsive, but no screen was
  designed for phones).
