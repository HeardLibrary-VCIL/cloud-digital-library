# 0031. A standalone public site: its own package and stack, wired to the API by URL only

- **Status:** Accepted
- **Date:** 2026-10-10
- **Deciders:** project lead (public UI plan board, rounds 1 and 2); core team (slices P0 to P4)
- **Slice:** P0 to P4 (B1 adds optional API fields)

## Context

The project had a staff UI and anonymous Public and IIIF APIs, but no site for the public. The
project lead asked for one in the staff UI's "Reading Room" design ([0030](0030-staff-ui-on-shadcn-base-ui-and-tailwind.md)),
and then, in round 1 of the plan review: "completely decoupled from other stacks and libraries.
It should be able to be pulled out without any issues", a single-page app only, with no
page-head Lambda and no change to the staff UI. Round 2 approved the plan as revised.

The Public API already allows any origin (`Access-Control-Allow-Origin: *` on `/api/v1/*`,
manifests, `info.json` and tiles; [0021](0021-public-api-search-and-reads.md),
[0022](0022-iiif-presentation-3.md)), so a browser on another origin can use it as it is.

## Decision

We will build the public site as **one self-contained package, `packages/public-ui`**, deployed
by **its own stack, `Cdl-<stage>-PublicSite`**, which meets the rest of the system only at the
Public API's URL.

- **The package depends on npm packages only.** ESLint refuses `@cdl/*`, paths that leave the
  package and undeclared packages. The design tokens, fonts, base styles, `theme.json` loader
  and shadcn/ui components were copied from the staff UI once and evolve on their own. API types
  come from a vendored copy of the Public API's OpenAPI document. `npm run verify` runs the
  **pull-out test**: it copies the package to a temporary folder, installs it from the npm
  registry, then lints, type-checks, tests and builds it there.
- **One build serves any deployment.** The host serves `config.json` (`apiBaseUrl`), `site.json`
  (content) and `theme.json` (branding, the staff UI's format) next to `index.html`. The built
  `dist/` runs on any static host that serves them and applies the CSP below.
- **Its own stack.** `PublicSiteStack` takes the API's URL as a plain string for the stages
  `infra/public-site.json` lists (since [0038](0038-local-deployment-target.md) `npm run deploy`
  reads it from the deployed Edge stack's outputs; `cdl.local.json` or
  `-c publicSiteApiBaseUrl=` names another API) and
  builds a bucket, a CloudFront distribution with OAC, a viewer-request function that serves
  `/index.html` for paths without a file extension, missing files answered with the site and a
  404, and the response headers. It uses no construct or export of another stack, nothing
  depends on it, and destroying it removes the site and nothing else. It stays in the one CDK
  app ([0002](0002-one-cdk-app-all-serverless.md)), so it keeps the deploy guard, the tags and
  the stage budget: `npm run deploy -- --stage demo --stack PublicSite` deploys only it.
- **CSP.** `default-src 'self'; script-src 'self'`; styles from the site plus OpenSeadragon's
  and sonner's injected `<style>` elements by SHA-256 hash (an infra test recomputes them from
  the site's installed copies); `img-src` and `connect-src` add the API's origin; `font-src
'self'` (the build never inlines fonts as `data:` URLs); no framing, no objects.
- **Caching.** `assets/*` (hashed) for a year, immutable, and kept on later deploys so an open
  page can still load its lazy chunks; `index.html`, the three JSON files and `robots.txt` with
  `no-cache`, plus an invalidation on each deploy.
- **Single-page app only.** No page-head Lambda: page titles and descriptions are set in the
  browser, and search engines index the rendered pages (`robots.txt` allows them). A missing
  route shows a client-side "not found" marked `noindex` (a missing file gets a real 404). Every
  shared link gets one site-wide preview card: the build writes the name, home title,
  description and an image (`og:*`) into `index.html` from the deployment's files.
- **Viewer.** OpenSeadragon with the site's own reader chrome, loaded only on work pages.
  Clover and Mirador render unstyled under this CSP (measured), so the site links out to them.
- **No analytics** in v1: no cookies, no banner.
- **Tests.** Component tests with axe on recorded API answers; CDK assertions and cdk-nag for
  the stack; and a Playwright suite (`tests/public-site`, `npm run test:public-site`) that runs
  against a local copy served with the stack's headers on Cdl-demo's API, then against the
  deployed site (`PUBLIC_SITE_URL`). It needs no users and no new stage, and fails on axe
  findings, CSP violations and page errors.

## Alternatives considered

- **A shared UI kit (`packages/ui`) used by both UIs** (round 1 of the plan) — less copied code,
  but the site could not be pulled out, and the staff UI would change. Rejected by the project lead.
- **A second distribution in the Edge stack, proxying the API on the same origin** — no CORS,
  but it ties the site to the Edge stack and redeploys it.
- **Server-side page heads (a Lambda@Edge or function)** — per-item link previews, canonical
  URLs and real 404s for routes, at the cost of a server. Deferred: the project lead asked for a
  single-page app only.
- **Deploying outside the CDK app** (a script uploading `dist/`) — more portable, but outside
  the deploy guard, tags and budget. The built `dist/` keeps that option open.
- **Clover or Mirador as the viewer** — larger (≈960 KB and ≈476 KB gzipped against ≈86 KB) and
  both need inline styles the CSP refuses.

## Consequences

- The copied design drifts from the staff UI over time; both read the same `theme.json`
  format, so one file still brands both.
- A change of API host is one value, which drives `config.json` and the CSP: the stage's Edge
  output, read at each deploy, or the explicit `apiBaseUrl` that overrides it.
- Link previews are the same for every page, there is no sitemap, and facets combine with AND
  only, until server-side pages or new API listings are wanted.
- An OpenSeadragon or sonner upgrade that changes its injected CSS fails `verify` until the
  stack's hashes are updated.
- The demo stage's site calls Cdl-demo's API (`https://<STAFF_UI_DOMAIN>/api/v1`);
  the staff UI and its distribution are unchanged.
