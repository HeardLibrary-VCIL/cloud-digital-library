# 0014. Serve IIIF images from a vendored serverless-iiif Lambda behind CloudFront OAC

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §4, §6.1, §6.7; slice S3)
- **Slice:** S3

## Context

The plan picks samvera/serverless-iiif (Apache-2.0) on `iiif-processor` for the IIIF Image API
2.1/3.0, but not its SAR template: that template hard-codes a public Function URL
(`AuthType: NONE`, `template.yml:152-154`), so anyone could bypass CloudFront. The plan leaves
open how the wrapper is vendored, how the function learns the public base URL for `info.json`
ids, how responses are cached, and how sharp (a native module) is packaged without Docker.

## Decision

- **Vendor the wrapper, not the template.** `packages/iiif-image/src/serverless-iiif/` holds
  upstream `src/{contracts,helpers,index,resolvers,streamify}.ts` at commit `98f20a2` under
  their own Apache-2.0 `LICENSE`, each with a header naming the source and our changes (listed
  in that directory's README). We depend on `iiif-processor` 8.0.4 (pinned) and sharp 0.35.
- **Harden it while porting.** Upstream's preflight mode (`x-preflight-location`), which lets
  a caller name the S3 bucket and key, is removed. Identifiers must be canonical file-set UUIDs
  and resolve to pairtree keys (ADR 0015); anything else is a 404 before S3 is called. 5xx
  responses never carry upstream messages (which embed bucket and key). The IAM role may
  `s3:GetObject` on `derivatives/pyramids/*` only; without `s3:ListBucket`, a missing key is a
  403 from S3, which the resolver maps to 404.
- **Lock the origin.** The Function URL uses `AWS_IAM` auth and `RESPONSE_STREAM`, and is
  reached only through a CloudFront origin access control (SigV4, always sign). The only Lambda
  permissions are CloudFront's `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`
  (`InvokedViaFunctionUrl`), both scoped to this distribution's ARN.
- **Base URL from a viewer-request CloudFront Function.** With OAC, the origin must receive the
  Function URL's own `Host`, so a JS 2.0 CloudFront Function copies the viewer's `Host` into
  `X-Forwarded-Host` (overwriting any value the viewer sent), which the wrapper already prefers.
  Setting the domain as an environment variable instead would be a CDK cycle (the function URL
  is the distribution's origin).
- **Caching.** Behaviours `/iiif/2/*` and `/iiif/3/*` use one cache policy: TTL 365 days (plan:
  tiles 1 year), cache key = path + `X-Forwarded-Host`, no query strings, cookies or `Accept`
  (better hit rate; the wrapper's default `info.json` content type is used). A re-ingest of a
  file set will invalidate its paths through the outbox (S11). Every response gets HSTS,
  `nosniff`, `X-Frame-Options: DENY` and a referrer policy.
- **No Docker for sharp.** esbuild bundles the handler as minified ESM with sharp external; an
  `afterBundling` hook installs the lock-file version of sharp for `linux`/`arm64`/`glibc` with
  `npm --os/--cpu/--libc` in a temporary directory outside the repository, then moves it next to
  the bundle (~20 MB). CDK runs each hook command in its own shell from the project root, so the
  hook is one command. The CDK assertion tests skip bundling; `npm run synth` in `verify`
  bundles for real.
- **Sizing.** 3008 MB (the plan's "3 GB"; the sandbox account's Lambda quota rejects anything
  above 3008 MB), 10 s, arm64, Node.js 24, X-Ray, JSON logs in a stage-owned log group (the
  `CdlFunction` construct).

## Alternatives considered

- **Deploy the SAR application** — public Function URL; no control over IAM or bundling.
- **Function URL with `AuthType: NONE` plus a secret header from CloudFront** — the secret
  ends up in the template and the origin stays reachable; OAC needs no secret.
- **API Gateway in front of the Lambda** — adds cost and a 10 MB payload limit; Function URLs
  stream responses.
- **Lambda layer or Docker image for sharp** — a layer still needs the linux build from
  somewhere, and Docker is not available (ADR 0002).

## Consequences

- Upstream fixes must be merged by hand; the per-file headers and the README table record
  what differs. Our code style applies to the vendored files.
- `npm run synth` needs the npm registry (or npm's cache, `--prefer-offline`) to fetch the
  linux sharp build.
- The default `*.cloudfront.net` certificate pins CloudFront's TLS policy; `TLSv1.2_2021` needs
  a custom domain (production). WAF and CloudFront access logs are not enabled yet (cdk-nag
  CFR2 and CFR3 acknowledged; S12/S13).
- The account's 3008 MB Lambda memory ceiling also applies to the planned 8 GB pyramid step
  (S5b): it needs a quota increase or a smaller-memory design.
- A very large `full/max` request can still use the whole 10 s budget; S13 load-tests tiles and
  may add `maxWidth`/`maxArea` limits.
