# Developing

The repository's layout, setup and checks, the staff UI and public site in development, the tests
and the database. To deploy a stage, start with the [README](../README.md); the details are in
[Deploying](deploying.md).

## Layout

```
infra/         CDK app: bin/cdl.ts, lib/stages.ts, lib/deployment-target.ts, lib/stacks/*, lib/constructs/*, test/
openapi/       admin.json, public.json: the Admin and Public APIs' OpenAPI 3.1 documents (emitted, diff-checked)
packages/*     application code, one npm workspace per package (see packages/README.md)
tests/         integration/ and e2e/ (run against a deployed stage)
scripts/       aws-guard.sh, deploy.sh, destroy.sh, test-integration.sh, test-e2e.sh, iiif-validator.sh,
               seed-demo.ts (+ tests), check-private.mjs
demo/          demo stage sample content: seed and live-batch sheets, collections, image sources
docs/          development.md, deploying.md, reference/ (APIs, search, events), adr/ (decisions),
               plan/ (approved build plan), overview/ (project overview page), demo/ (presenter's guide)
```

## Prerequisites

- Node.js 24 (`.nvmrc`) and npm 11
- AWS CLI v2 and a profile for your AWS account, named in your local `cdl.local.json`, for
  deploys only ([Deploy to your own AWS account](deploying.md#deploy-to-your-own-aws-account))
- No Docker is needed for anything.

## Setup

```sh
npm ci
npm run hooks:install   # optional: lefthook pre-commit (lint, format, typecheck) and pre-push (verify)
```

`package.json` denies the install scripts of `lefthook`, `esbuild` and `fsevents` (`allowScripts`): esbuild
works without its postinstall check, and Git hooks are only installed when you ask for them.

## Verify

```sh
npm run verify
```

runs, in order: ESLint (type-aware, zero warnings), Prettier check, `tsc` in every workspace,
vitest (unit tests, CDK assertion and snapshot tests, script tests), `cdk synth` of a dev, the
test and the demo stage with cdk-nag AwsSolutions checks, and `npm audit --audit-level=high`.
Nothing in `verify` calls AWS. The synth bundles the Lambda functions with esbuild and installs
sharp's linux-arm64 build from the npm registry (or npm's cache) for the IIIF function.

## Staff UI

`packages/admin-ui` is the staff interface (React, Vite, shadcn/ui on Base UI and Tailwind CSS,
[ADR 0030](adr/0030-staff-ui-on-shadcn-base-ui-and-tailwind.md)): a home dashboard, works
list and search, a work editor (About form generated from the MODS profile, Structure order of
file sets, a deep-zoom Viewer on the IIIF image service that also plays video and audio,
Collections, History), collections, and
the batch, export and import screens: upload a sheet and files (or a folder) straight to S3,
validate, read the error table, approve and follow processing; download CSV or MODS exports; import an
edited sheet ([ADR 0028](adr/0028-batch-screens-and-browser-uploads.md)). The upload panel offers
sample ingest sheets by kind of work and a column guide, bundled from
[packages/admin-ui/public/templates](../packages/admin-ui/public/templates/ingest-sheet-guide.md) and
checked against the validator by a test ([ADR 0056](adr/0056-sample-sheets-and-fix-it-checks.md)). It is
served by the stage's CloudFront at the Edge stack output `AdminUiUrl`, on the same origin as
the Admin API (`/api/admin/*`) and IIIF images, and signs staff in through Cognito managed login
(authorization code + PKCE) at `CognitoDomainUrl`
([ADR 0024](adr/0024-staff-ui-hosting-and-sign-in.md)). Each deploy builds it with Vite
and uploads it; there is no separate UI deploy.

```sh
CDL_UI_PROXY=https://<distribution>.cloudfront.net npm run dev -w @cdl/admin-ui
# http://localhost:5173 against a deployed dev stage (dev stages accept this sign-in callback)
```

A deployment brands the UI (name, logo, colours, fonts) with `infra/ui-theme.json`, without a
separate build: see [Theme the staff UI for your institution](theming/THEME-GUIDE.md).

## Public site

`packages/public-ui` is the public site, a single-page app on the anonymous Public API in the
staff UI's design ([ADR 0031](adr/0031-standalone-public-site.md)). It stands alone: npm
dependencies only, its own copy of the design, and the API reached only at the URL in its
`config.json`; root `npm run verify` copies it out of the repository and builds and tests it
there (see its README). The PublicSite stack serves it at the output `PublicSiteUrl`, for the
stages `infra/public-site.json` lists (demo). It calls the stage's own Public API: `npm run deploy`
reads the deployed Edge stack's output `PublicApiBaseUrl` and passes it to the app as a plain
string (`-c deployedApiBaseUrl=`), so the stack references no other stack and nothing about the
deployment is written down. Its link-preview image is the IIIF image of the file set
`previewFileSetId` there, on the same host. To point a site at another API (another account, a
deployment outside this app), set `stages.<stage>.publicSite.apiBaseUrl` (and optionally
`previewImage`) in `cdl.local.json`, or pass `-c publicSiteApiBaseUrl=https://<host>/api/v1`,
which also gives an unlisted stage a site. Until the Edge stack exists (a stage's first deploy)
the site is left out with a warning and comes with the next deploy; `--stack PublicSite` fails
instead. Each deploy of that stack builds the site with Vite and uploads it. The built `dist/`
also runs on any static host.

```sh
PUBLIC_UI_API=https://<distribution>.cloudfront.net/api/v1 npm run dev -w @cdl/public-ui
npm run deploy -- --stage demo --stack PublicSite     # only the site's stack
npm run test:public-site                              # Playwright, locally on Cdl-demo's API
                                                      # (PUBLIC_SITE_API, else cdl.local.json,
                                                      # else the Cdl-demo-Edge outputs)
PUBLIC_SITE_URL=https://<site>.cloudfront.net npm run test:public-site   # a deployed site
PUBLIC_SITE_STAGE=share npm run test:public-site     # share's works, site.json and API
PUBLIC_SITE_WEBKIT=1 npm run test:public-site         # also play video and audio in WebKit
                                                      # (once: npx playwright install webkit)
```

## Integration tests

```sh
npm run test:integration -- --stage dev-mz           # guard -> vitest tests/integration
```

They run against a deployed stage with the deployment profile, upload run-scoped fixtures
and delete them afterwards. The Admin API tests create throwaway users in that stage's user pool
(one per group, via `AdminCreateUser`), sign them in with `ADMIN_USER_PASSWORD_AUTH` (allowed
outside demo only) and delete them, their works and collections when done. The IIIF conformance check runs the official IIIF Image API validator
(`scripts/iiif-validator.sh`, pinned `iiif-validator` from PyPI in `.cache/iiif-validator`;
needs `python3` and libmagic, e.g. `brew install libmagic`). The search benchmark seeds 10,000
synthetic works (run-scoped prefix, deleted afterwards) and checks search p95 against the
budgets in ADR 0021; it adds a few minutes to a run. The IIIF Presentation tests run the
official presentation validator (`scripts/presentation-validator.sh`, `IIIF/presentation-validator`
at a pinned commit in `.cache/presentation-validator`; needs Python ≥ 3.10 or `uv`) and a
Mirador smoke test in headless Chrome (set `CHROME_PATH` if Chrome is elsewhere).

```sh
npm run test:e2e -- --stage dev-mz                   # guard -> Playwright against the staff UI
```

The end-to-end tests drive the staff UI in your installed Google Chrome (Playwright,
`channel: chrome`; nothing is downloaded): they sign in through managed login as throwaway
admin, editor and viewer users, seed a work with two image file sets, exercise every screen,
run axe (WCAG 2.2 AA) on each and fail on any console error or CSP violation, then delete what
they created. They refuse `demo`, where test users cannot sign in. `metadata.spec.ts` (S9) also
ingests a one-file batch through the batch screens, downloads a CSV export and imports it
edited, which takes a few minutes.

## Database

Aurora PostgreSQL 17 Serverless v2 in the Data stack (0 ACU when idle), reached only through
the RDS Data API ([ADR 0003](adr/0003-aurora-postgresql-system-of-record.md),
[ADR 0018](adr/0018-aurora-cluster-configuration.md)). `packages/db` holds the drizzle
schema, the SQL migrations and the coded-term seeds. Each deploy that changes the migrator runs
it as a CDK Trigger: pending migrations in one transaction, then the seeds
([ADR 0017](adr/0017-schema-and-migrations.md)).

```sh
npm run db:generate -w @cdl/db      # after editing packages/db/src/schema.ts: writes the next migration
npm run seeds:generate -w @cdl/db   # refresh rights statements, CC licenses, MARC relators
```

Unit tests run every migration on PGlite (PostgreSQL in WebAssembly), so `verify` needs no
database server. Data integration tests wake a paused writer first (allow about 30 s).
