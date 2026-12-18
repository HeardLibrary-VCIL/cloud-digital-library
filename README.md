# Cloud Digital Library

An open-source, serverless digital library that any library, archive or museum can deploy to its
own AWS account: works and collections with MODS metadata, batch ingest of TIFF masters, IIIF
Image and Presentation 3, and search. One TypeScript AWS CDK app; Aurora PostgreSQL
Serverless v2, S3, Lambda, Step Functions, HTTP APIs and CloudFront. It began as a pilot for
CU Boulder (see [Credits](#credits)).

**Demo:** a fresh deploy to an AWS account, sample content loaded, then keyword and image search
(3 min 43 s, no sound; also in the repository as
[docs/media/deploy-walkthrough.mp4](docs/media/deploy-walkthrough.mp4)).

https://github.com/user-attachments/assets/93fc054f-c298-455b-acd4-7de84f1fac9c

## What you need

- Node.js 24 (`.nvmrc`) and npm 11
- For deploys only: the AWS CLI v2 and a profile for an AWS account you may deploy to
- No Docker is needed for anything.

## Set up and verify

```sh
npm ci
npm run verify   # lint, format, typecheck, tests, cdk synth, audit; nothing in it calls AWS
```

## Deploy to your own AWS account

Watch the [deploy walkthrough](docs/media/deploy-walkthrough.mp4) (3 min 43 s, no sound): these
steps on a real dev stage, then sample content, the staff UI and search.

```sh
cp cdl.local.example.json cdl.local.json   # gitignored: fill in your account id, region and profile
aws sso login --profile <AWS_PROFILE>      # or however you sign in to that profile
scripts/aws-guard.sh                       # "OK: profile '<AWS_PROFILE>' is account <ACCOUNT_ID>"
npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION> --profile <AWS_PROFILE>   # once per account and region

npm run deploy -- --stage dev-<name>       # guard -> verify -> cdk deploy (all stacks)
npm run urls -- --stage dev-<name>         # staff UI, APIs and sign-in, from the stack outputs
```

`<name>` is yours: up to 12 lowercase letters or digits. Skip the bootstrap if the account
already has a `CDKToolkit` stack. A dev stage has the staff UI, both APIs and IIIF; the public
site is deployed for the stages `infra/public-site.json` lists. Each step, `cdl.local.json` and
the other stages are explained in [Deploying](docs/deploying.md).

## Sign in

Staff sign in to the staff UI through Cognito; an administrator creates each user and adds it to
one of the groups `admin`, `editor` or `viewer`:

```sh
POOL=$(aws cloudformation describe-stacks --stack-name Cdl-dev-<name>-Data --profile <AWS_PROFILE> \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
aws cognito-idp admin-create-user --user-pool-id "$POOL" --username <user> --profile <AWS_PROFILE> \
  --user-attributes Name=email,Value=<you@example.edu> Name=email_verified,Value=true
aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL" --username <user> --group-name admin \
  --profile <AWS_PROFILE>
```

Cognito emails a temporary password. Open the staff UI URL that `npm run urls` printed, sign in
and choose a new password (12 characters or more, with upper and lower case, a digit and a symbol).

## Tear it down

```sh
npm run destroy -- --stage dev-<name>      # guard -> cdk destroy (refuses demo and share)
```

## More

|                | Page                                                             | What is in it                                                               |
| -------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Guides**     | [Deploying](docs/deploying.md)                                   | Stages and stacks, `cdl.local.json`, tearing down, the demo stage           |
|                | [Developing](docs/development.md)                                | Layout, `npm run verify`, the staff UI and public site, tests, the database |
|                | [Demo guide](docs/demo/DEMO-GUIDE.md)                            | The presenter's script for the demo stage                                   |
|                | [Theming the staff UI](docs/theming/THEME-GUIDE.md)              | Name, logo, colours and fonts for your institution                          |
| **Reference**  | [Admin API](docs/reference/admin-api.md)                         | Staff routes, batch ingest, exports and re-imports                          |
|                | [Public API and search](docs/reference/public-api-and-search.md) | Search, IIIF Presentation 3, image search                                   |
|                | [Events](docs/reference/events.md)                               | The outbox relay, collection cascade and cache invalidation                 |
|                | [OpenAPI documents](openapi/)                                    | `admin.json` and `public.json`                                              |
| **Background** | [Overview](docs/overview/overview-2026-10.html)                  | One page to open in a browser: architecture, features, testing, limits      |
|                | [Earlier overview](docs/overview/index.html)                     | The S0–S9 overview                                                          |
|                | [Build plan](docs/plan/README.md)                                | What the slice and section references mean                                  |
|                | [Decisions](docs/adr/README.md)                                  | Every ADR                                                                   |
|                | [ADR 0029](docs/adr/0029-rename-to-cloud-digital-library.md)     | Names and conventions                                                       |
| **Legal**      | [License](LICENSE)                                               | MIT                                                                         |
|                | [NOTICE](NOTICE)                                                 | Third-party code                                                            |
|                | [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)               | Their licenses                                                              |

## Credits

Cloud Digital Library was originally built as a CU Boulder pilot (the
early decision records tell that story). The
Vanderbilt Cloud Innovation Lab is a contributor. It is released under the [MIT license](LICENSE)
for any digital library to use.
