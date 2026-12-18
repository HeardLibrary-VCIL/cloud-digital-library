# 0038. Keep the deployment target out of the repository, in a gitignored `cdl.local.json`

- **Status:** Accepted; supersedes the committed `infra/deployment.json` of
  [0029](0029-rename-to-cloud-digital-library.md)
- **Date:** 2026-10-12
- **Deciders:** project lead (the account id, profile and SSO session must not be public; every clone
  deploys to its own account); core team (file format, precedence, the check)

## Context

[0029](0029-rename-to-cloud-digital-library.md) put the AWS account, region, CLI profile and
SSO session every stage deploys to in one committed file, `infra/deployment.json`, holding the
sandbox the project is developed in. Before the repository goes public, the project lead asked that
the account id, the profile and SSO session names (and the SSO role name the plan recorded)
leave the code and its history, while the project keeps deploying to that account and anyone
who clones it can deploy to their own.

## Decision

- **A local file.** The target lives in `cdl.local.json` at the repository root, which git
  ignores; `cdl.local.example.json` (committed) shows its shape with placeholders. JSON rather
  than a `.env.local` file: it is what the previous file used, the CDK app and the scripts parse
  it with the same code and the same validation, and it nests the per-stage overrides below,
  where an env file would need a naming scheme. The `.env.*` pattern is already ignored too, so
  an env file would not have been safer.
- **One resolver.** `infra/lib/deployment-target.ts` resolves a stage's target: environment
  variables (`CDL_AWS_ACCOUNT`, `CDL_AWS_REGION`, `CDL_AWS_PROFILE`, `CDL_SSO_SESSION`), then
  the stage's entry under `"stages"`, then the file's top level; `AWS_PROFILE` only when
  nothing else names a profile, so a shell left on another profile cannot redirect a deploy
  (the guard would refuse it anyway). `CDL_LOCAL_CONFIG` points at another file. It imports
  only `node:` modules, so `scripts/lib/deployment.sh` runs the same file with `node` (type
  stripping); the duplicated validation in the shell is gone.
- **Per stage.** `scripts/aws-guard.sh --stage <stage>` checks the stage's own target;
  `deploy.sh`, `destroy.sh`, `test-integration.sh`, `test-e2e.sh` and `npm run demo` pass their
  stage. Without `--stage` the guard checks the top level.
- **Synth without a target.** With no file and no `CDL_AWS_ACCOUNT`, the CDK app synthesizes for
  the placeholder account `123456789012` (AWS's documentation example) and says so on stderr,
  so a fresh clone runs `npm run verify`. The scripts refuse with instructions; a direct
  `cdk deploy` of a placeholder synth fails because the credentials are for another account.
  Unit tests pin the placeholder through `CDL_AWS_*` in `infra/vitest.config.ts`, so local
  config never reaches snapshots.
- **Deployed URLs from stack outputs, not config.** A stage's distributions are not written down
  anywhere, not even in `cdl.local.json`: what needs them reads the deployed stacks' outputs
  (CloudFormation DescribeStacks, read-only). The public site's API was the one URL a template
  needed. `deploy.sh` (and `destroy.sh`) read `PublicApiBaseUrl` of the deployed
  `Cdl-<stage>-Edge` with the AWS CLI and pass it as `-c deployedApiBaseUrl=`; the PublicSite
  stack gets it as a plain string, so it still references no other stack and can be pulled out
  ([0031](0031-standalone-public-site.md)). An explicit API wins over it, for a site on an API
  in another account or outside this app: `-c publicSiteApiBaseUrl=`, else
  `stages.<stage>.publicSite.apiBaseUrl` in `cdl.local.json`, else `apiBaseUrl` in
  `infra/public-site.json` (which lists the stages that have a site). The link-preview image is
  no longer a URL either: `infra/public-site.json` names the file set (`previewFileSetId`, demo
  content, not private) and the app builds its IIIF URL on the API's host (a `previewImage` URL
  still overrides it). Before the Edge stack exists (a stage's first deploy) a listed stage
  synthesizes without its PublicSite stack and warns, and the next deploy adds it; `--stack
PublicSite` passes `-c requirePublicSite=true`, which fails instead. `npm run verify` (and
  the infra tests) synthesize with AWS's example `d111111abcdef8.cloudfront.net` as the deployed
  API, so every clone checks the demo's site offline. `npm run urls -- --stage <stage>` prints a
  stage's URLs from its Edge and PublicSite outputs (the Edge stack gained `AdminApiBaseUrl` for
  it); `tests/public-site` and `npm run demo` read the outputs the same way
  (`scripts/lib/stack-outputs.ts`). Docs write deployed hosts as `<STAFF_UI_DOMAIN>` and
  `<PUBLIC_SITE_DOMAIN>` and point at `npm run urls`; tests and fixtures use the example domain.
  Infra tests read the placeholder target from `infra/test/fixtures/cdl.local.json`.
- **A check in `verify`.** `scripts/check-private.mjs` (`npm run check:private`, first in
  `verify`) fails when a tracked or new file holds a 12-digit account id other than the
  examples (`123456789012`, `111122223333`, one digit repeated; the last group of a UUID is
  not an account id), an `AWSReservedSSO_` role name, a CloudFront domain other than the
  example, a Cognito user pool id, a home directory path with a real user name, the machine's
  user name and git email, or the account, profile, SSO session, public-site hosts and
  `"private"` strings of the local target. It reads the private values from `cdl.local.json`,
  the environment and the machine, so the check itself names none of them.
- **Redaction.** Tests, snapshots and recorded fixtures use `123456789012`; docs use
  `<ACCOUNT_ID>`, `<AWS_PROFILE>` and `<SSO_SESSION>`. Local paths are written `~/...` and
  example people `jdoe@example.edu`. Dated pages (the overview pages, earlier ADRs) are
  redacted the same way, identifiers only. The approved plan is not
  published ([docs/plan](../plan/README.md)). The git history is rewritten separately.

## Consequences

- A clone deploys to its own account by creating one file (README, "Deploy to your own AWS
  account"); nothing in the repository names the project's sandbox.
- Templates synthesized with the same target are unchanged; the CDK app gained no lookups (the
  deploy script does the one read, before `cdk`). The demo's PublicSite template synthesized from
  the looked-up API is byte-identical to the one from the URLs formerly in `cdl.local.json`.
- A deploy that includes the PublicSite stack needs read access to the Edge stack's outputs,
  which any deploy role has; a public site whose API is elsewhere needs only the override.
- The sandbox's maintainers keep their `cdl.local.json` outside version control; a new machine
  needs it before the first deploy.
- `check:private` can only find the local target's values on a machine that has them; the
  generic patterns run everywhere.
