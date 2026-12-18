# Deploying

Stages, deploying to your own AWS account step by step, deploying and tearing down, and the demo
stage. The short version is in the [README](../README.md).

## Stages

Defined in [infra/lib/stages.ts](../infra/lib/stages.ts), all in the account and region of the
deployment target (below):

| Stage        | Use                           | Removal           | Logs | Deploys from                       |
| ------------ | ----------------------------- | ----------------- | ---- | ---------------------------------- |
| `dev-<name>` | one per developer (≤12 chars) | destroy           | 14 d | working tree, verify green         |
| `test`       | integration tests             | destroy           | 14 d | clean HEAD                         |
| `demo`       | demos                         | retain, protected | 30 d | clean HEAD tagged `demo-YYYYMMDD`  |
| `share`      | shared with testers           | retain, protected | 30 d | clean HEAD tagged `share-YYYYMMDD` |

Stacks are named `Cdl-<stage>-<Name>` (Foundation, Data, Ingest, Api, Edge, Ops, and PublicSite where configured), physical names start
with `cdl-<stage>`, and every resource is tagged `Project=cdl`, `Stage`, `Owner`. A second
`demo` deploy on one day takes a `demo-YYYYMMDD-N` tag. `share` is a second stage of kind demo
with its own URLs, content and staff, for testers, so they never disturb `demo`
([demo guide](demo/DEMO-GUIDE.md#share-stage)).

**Deployment target.** The AWS account, region and CLI profile the stages deploy to (and the
SSO session for login hints) are not committed: each clone names its own in the gitignored
`cdl.local.json` ([below](#deploy-to-your-own-aws-account),
[ADR 0038](adr/0038-local-deployment-target.md)). The CDK app and every script read it
through [infra/lib/deployment-target.ts](../infra/lib/deployment-target.ts), and
`scripts/aws-guard.sh` refuses to run unless the profile resolves to that account. Without it,
`verify` and `cdk synth` still work, for the placeholder account `123456789012`; deploys refuse.

| Stack      | Contents                                                                                                                                                                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundation | isolated VPC (no NAT), EventBridge bus, SNS alarm topic                                                                                                                                                                                                                    |
| Data       | S3 buckets (`access-logs`, `ingest`, `masters`, `derivatives`, `artifacts`, `media`), Aurora, migrator, Cognito user pool and managed login domain (stateful)                                                                                                              |
| Ingest     | `ingest-validate` Lambda and its DLQ; the IngestBatch state machine, its step Lambdas (`ingest-batch`, `-mime`, `-digest`, `-exif`, `-master`, `-pyramid`, `-probe`, `-media-collect`, `-pdf-split`, `-pdf-page`, `-pdf-cover`, `-finalize`) and the MediaConvert job role |
| Api        | Admin HTTP API (Cognito JWT authorizer on every route) and Public HTTP API (anonymous), with their Lambdas; the `metadata-jobs` function (exports and re-imports) and its DLQ                                                                                              |
| Edge       | CloudFront: staff UI (`ui` bucket), Admin API at `/api/admin/*`, Public API at `/api/v1/*`, IIIF image Lambda (`AWS_IAM` + OAC) at `/iiif/2/*`, `/iiif/3/*`, `media` bucket (OAC) at `/media/*`                                                                            |
| Ops        | tag-scoped budget                                                                                                                                                                                                                                                          |
| PublicSite | the public site: its own bucket and CloudFront distribution with SPA routing and its CSP; wired to the rest only by the Public API's URL (stages in `infra/public-site.json`)                                                                                              |

The IIIF Image API base URL is the Edge stack output `IiifImageBaseUrl`
(`https://<distribution>.cloudfront.net/iiif/3`); image identifiers are file-set UUIDs whose
pyramids live at `pyramids/<pairtree>/<uuid>.tif` in the derivatives bucket
([ADR 0014](adr/0014-iiif-image-service-behind-cloudfront-oac.md),
[ADR 0015](adr/0015-pairtree-keys-for-file-set-objects.md)).

## Deploy to your own AWS account

You need an AWS account you may deploy to (the stages create VPCs, Aurora Serverless, S3,
CloudFront, Cognito, Lambda and Step Functions; an administrator or equivalent deploy role), the
AWS CLI v2 with a profile for it, and the [setup](development.md#setup) (`npm ci`).

1. **Name the target.** Copy the example and fill in your account id, region, profile and, for
   an IAM Identity Center (SSO) profile, its SSO session (drop `ssoSession` otherwise):

   ```sh
   cp cdl.local.example.json cdl.local.json   # gitignored: never commit it
   ```

   ```json
   {
     "account": "<ACCOUNT_ID>",
     "region": "us-east-1",
     "profile": "<AWS_PROFILE>",
     "ssoSession": "<SSO_SESSION>"
   }
   ```

   `"stages": { "demo": { "account": "...", "profile": "..." } }` overrides any value for one
   stage. Deployed URLs do not go here: deploys and scripts read them from the stack outputs
   (`npm run urls -- --stage <stage>` prints them). Only a public site pointed at another API
   needs `"stages": { "demo": { "publicSite": { "apiBaseUrl": "https://<host>/api/v1" } } }`.
   An optional top-level `"private": ["..."]` lists more strings `check:private` must never find
   in the repo (e.g. your distribution domains, or names of people, partners and internal tools
   that must stay out of a public repository). Environment variables override the file: `CDL_AWS_ACCOUNT`, `CDL_AWS_REGION`,
   `CDL_AWS_PROFILE`, `CDL_SSO_SESSION` (with all three of the first set, no file is needed).
   `AWS_PROFILE` is used only when neither `CDL_AWS_PROFILE` nor the file names a profile, so a
   shell left on another profile cannot redirect a deploy. `CDL_LOCAL_CONFIG` points at another
   file.

2. **Sign in** and check the guard:

   ```sh
   aws sso login --sso-session <SSO_SESSION>   # or: aws sso login --profile <AWS_PROFILE>
   scripts/aws-guard.sh                        # "OK: profile '<AWS_PROFILE>' is account <ACCOUNT_ID>"
   ```

3. **Bootstrap CDK** once per account and region (skip it if the account already has a
   `CDKToolkit` stack; in a shared account, never modify someone else's):

   ```sh
   npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION> --profile <AWS_PROFILE>   # from the repo root
   ```

4. **Deploy** a dev stage (`dev-` and up to 12 lowercase letters or digits), then list its URLs:

   ```sh
   npm run deploy -- --stage dev-<name>
   npm run urls -- --stage dev-<name>    # staff UI, public site, APIs, sign-in, from stack outputs
   ```

`npm run verify` (and so every deploy) runs `check:private`, which fails if a tracked or new
file contains an AWS account id other than the examples (`123456789012`, `111122223333`, one
repeated digit), an `AWSReservedSSO_…` role name, a CloudFront domain other than AWS's example
`d111111abcdef8.cloudfront.net`, a Cognito user pool id, a `/Users/<name>/` or `/home/<name>/`
path, your user name or git email, or the account, profile, SSO session, public-site hosts and
`"private"` strings of your `cdl.local.json`, or one of the project's own private terms (kept
in the script as hashes, so it names none of them). With `--range <revisions>` it checks those
commits' messages too; the pre-push hook runs it with `--pushed`, and the `Privacy` workflow
(`.github/workflows/privacy.yml`) runs it with gitleaks (`.gitleaks.toml`) on every push and
pull request ([ADR 0057](adr/0057-privacy-checks-before-push-and-in-ci.md)). Docs use `<STAFF_UI_DOMAIN>` (a stage's Edge
distribution) and `<PUBLIC_SITE_DOMAIN>` for deployed hosts; `npm run urls -- --stage <stage>`
prints the real ones from the stack outputs.

## Deploy and tear down

```sh
aws sso login --sso-session <SSO_SESSION>
npm run deploy -- --stage dev-mz                      # guard -> verify -> cdk deploy (all stacks)
npm run deploy -- --stage dev-mz --stack Foundation   # selected stacks only
npm run destroy -- --stage dev-mz                     # guard -> cdk destroy (refuses demo)
npm run urls -- --stage dev-mz                        # the stage's URLs, from its stack outputs
```

`scripts/aws-guard.sh` refuses to continue unless the stage's deployment profile resolves to its
deployment account (`cdl.local.json`). Optional environment: `CDL_OWNER` (Owner tag; defaults to the dev
name or `cdl-team`) and `CDL_ALARM_EMAIL` (subscribes an email to alarms and budget alerts).
Arguments after `--` go to `cdk` unchanged, e.g. `-- --require-approval never`.

## Demo stage

`demo` is long-lived (its Data stack is retained and termination-protected). It is seeded through
the batch API with Library of Congress sample content, staff users `demo-admin`, `demo-editor`
and `demo-viewer` (passwords only in the gitignored `.demo-credentials`), and restored after each
demo; see [demo/README.md](../demo/README.md) and the presenter's script
[docs/demo/DEMO-GUIDE.md](demo/DEMO-GUIDE.md).

```sh
npm run demo -- users | fetch | seed | media | wake | reset | token --user demo-editor
npm run demo -- batch --dir <dir> --key <key> --label <label>   # any batch folder (sheet.csv, files/)
npm run urls -- --stage demo     # its staff UI, public site and API URLs
```

To import LUNA CSV exports (CU's current digital library) into a stage, follow
[Importing LUNA exports into a stage](../packages/importers/README.md#importing-luna-exports-into-a-stage);
the CU sample collections loaded on demo are listed in
[demo/README.md](../demo/README.md#cu-sample-collections-demo-stage-only).

The demo client only allows managed login and `USER_SRP_AUTH`, so `token` signs in with SRP
(`scripts/lib/cognito-srp.ts`).

## Shared accounts

The project's sandbox account is shared with other teams: never modify the `CDKToolkit` bootstrap
stack, other teams' stacks or account-level settings, and destroy idle dev stages
([ADR 0009](adr/0009-shared-sandbox-account-guardrails.md)).
