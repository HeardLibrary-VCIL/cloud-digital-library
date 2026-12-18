# 0002. One TypeScript CDK app, all serverless

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (original ask), core team (build plan §4, §6.2)

## Context

The project lead asked for "one CDK package, everything in Lambda, all serverless". The repository is
local-only (no Git remote), the sandbox account is shared, the budget is small, and the build
toolchain must work without a Docker daemon.

## Decision

- The whole system is **one TypeScript AWS CDK app** (`infra/`, `aws-cdk-lib` 2.x, cdk-nag) in an
  npm-workspaces monorepo, with application code in `packages/*`.
- Each stage (`dev-<name>`, `test`, `demo`) deploys the same stacks, named `Cdl-<stage>-<Name>`:
  Foundation, Data, Ingest, Api, Edge, Ops (plan §6.2).
- Compute is **Lambda on arm64 with Node.js 24**, bundled by esbuild only; orchestration is
  Step Functions; storage is S3 and Aurora Serverless v2; the edge is CloudFront; the admin UI is
  a static site on S3 + CloudFront (not Amplify Hosting, which wants a connected Git remote).
- **No Docker, no NAT gateway, no always-on server.** Lambdas run outside the VPC and reach
  Aurora through the Data API.

## Alternatives considered

- **SAM / several CDK apps** — split deployment state and cross-app wiring for no benefit at
  this size.
- **Containers (Fargate + ALB, as in Meadow)** — an always-on floor of about $80/month and a
  Docker dependency.
- **Python CDK or Lambdas** — the reused code (serverless-iiif, iiif-processor, dc-api-v2) is
  TypeScript/JavaScript; Python waits for the AI work.

## Consequences

- Each stage idles at about $2–3/month and costs $15–35/month in active development (plan §6.12).
- `npm run verify` can test the whole system locally: unit tests, CDK assertions, cdk-nag.
- Long-running media work must fit Lambda limits (15 min, 10 GB memory and /tmp); a Fargate
  fallback for very large masters is recorded as a risk, not built.
