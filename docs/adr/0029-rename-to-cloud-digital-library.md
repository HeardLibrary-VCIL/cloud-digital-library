# 0029. Rename the project to Cloud Digital Library (`cdl`) and keep institution values in one file

- **Status:** Accepted; the deployment target moved out of the repository into a gitignored
  `cdl.local.json` ([0038](0038-local-deployment-target.md))
- **Date:** 2026-10-09
- **Deciders:** project lead (name), core team (naming rules)

## Context

The project was built as a CU Boulder pilot named "CU Digital Library", and every identifier
carried that name: the npm workspaces `@cudl/*`, stacks `Cudl-<stage>-*`, physical names
`cudl-<stage>-*`, the `Project=cudl` tag, constructs such as `CudlFunction`, environment
variables `CUDL_*`, the OpenAPI extension `x-cudl-minimum-role` and the PostgreSQL text search
configurations `cudl_english` and `cudl_simple`. The account guard, deploy scripts and stage
config hard-coded the shared sandbox account, its CLI profile and its SSO session.

The code is being open-sourced for any digital library, so the name and the defaults should
not assume one institution. The project lead asked for a descriptive name and chose "Cloud Digital
Library".

## Decision

We rename the project to **Cloud Digital Library**, short form **CDL**, with these rules:

| Where                                    | Form                     | Example                                    |
| ---------------------------------------- | ------------------------ | ------------------------------------------ |
| Prose, descriptions, page titles         | Cloud Digital Library    | "Cloud Digital Library demo: …"            |
| Root npm package                         | `cloud-digital-library`  | `package.json` `name`                      |
| Workspace packages                       | `@cdl/<package>`         | `@cdl/db`, `@cdl/admin-ui`                 |
| CloudFormation stacks                    | `Cdl-<stage>-<Name>`     | `Cdl-demo-Data`                            |
| Physical names, event bus, `Project` tag | `cdl-<stage>[-<suffix>]` | `cdl-demo-ingest-<account>`, `Project=cdl` |
| Classes and construct ids                | `Cdl<Name>`              | `CdlFunction`, `CdlBucket`, `CdlUserPool`  |
| Environment variables                    | `CDL_<NAME>`             | `CDL_STAGE`, `CDL_DB_CLUSTER_ARN`          |
| Database identifiers, OpenAPI extensions | `cdl_…`, `x-cdl-…`       | `cdl_english`, `x-cdl-minimum-role`        |
| Browser storage keys, advisory lock keys | `cdl.…`, `cdl:…`         | `cdl.auth.pending`                         |

Institution-specific deployment values live in one file, `infra/deployment.json`: the AWS
account, region and CLI profile every stage deploys to and the SSO session named in login hints.
`infra/lib/stages.ts` and every script (through `scripts/lib/deployment.sh`) read it, and
`aws-guard.sh` refuses unless the profile resolves to that account. The committed values are the
shared sandbox the project is developed in, so existing stages behave as before; an adopting
institution edits that file instead of the code.

CU Boulder stays where it is history or sample data: the context of earlier decision records, the
credits, and the sample records and test fixtures (Colorado photochroms, "Boulder (Colo.)").
Identifiers inside earlier ADRs were updated to the new names because they describe the
current code.

Migration `0005_search_tuning.sql` was edited in place (`cudl_english` → `cdl_english`) rather
than followed by a renaming migration. That is safe only because the rename also changes every
stack name: a `Cdl-<stage>-*` stage always starts with an empty database, and no `Cudl-*`
stack is ever updated from this code again.

## Alternatives considered

- **Keep `cudl` identifiers and change only the prose** — cheapest, but every resource name and
  package would still name one university.
- **Distinct brand names** (several were proposed) — the project lead preferred a descriptive name.
- **Rename the existing stacks in place** — CloudFormation cannot rename a stack, and physical
  names (buckets, user pool domain) are immutable; the renamed app deploys new stacks instead.
- **Environment variables for the account and profile** — easy to forget on one command; one
  committed file is read the same way by the CDK app, the scripts and the tests.

## Consequences

- A stage under the new names is a new set of stacks with new buckets, database, user pool and
  CloudFront distribution; data is not carried over. The old `Cudl-<stage>-*` stacks keep
  running until someone removes them by hand (the demo's data stack is termination-protected).
- Deploying `demo` twice on one day needs a second tag, so `deploy.sh` also accepts
  `demo-YYYYMMDD-N`.
- The repository directory and the plan files still say `cu-digital-library`/`cudl`; that is
  expected.
