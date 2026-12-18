# 0009. Guardrails for the shared sandbox account

- **Status:** Accepted; the account, region and profile now come from the gitignored
  `cdl.local.json` ([0038](0038-local-deployment-target.md), before that
  [0029](0029-rename-to-cloud-digital-library.md)); the identifiers below are redacted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §6.9, §6.12; slice S0)
- **Slice:** S0

## Context

All stages deploy to a shared sandbox account `<ACCOUNT_ID>` (us-east-1, profile
`<AWS_PROFILE>`) through an SSO **administrator** role. Other teams' stacks live in the same
account, and its CDK bootstrap (`CDKToolkit`, default qualifier) is shared. The
account is a linked account of an AWS Organization: it cannot list or activate cost allocation
tags (`ce:ListCostAllocationTags` returns "Linked account doesn't have access").

## Decision

- **Account guard.** `scripts/aws-guard.sh` refuses unless
  `aws sts get-caller-identity --profile <AWS_PROFILE>` returns `<ACCOUNT_ID>`. `deploy.sh` and
  `destroy.sh` run it first; every stack is also pinned to that account and region in
  `infra/lib/stages.ts`, so CDK refuses other credentials as well.
- **Region.** The organization's SCPs deny API calls outside `us-east-1`, and an `AWS_REGION`
  in the shell overrides the profile's region, so the guard calls STS with `--region us-east-1`
  and `deploy.sh`/`destroy.sh` export `AWS_REGION=us-east-1`.
- **Deploy path.** `scripts/deploy.sh --stage <stage>` runs guard → `npm run verify` →
  `cdk deploy -c stage=<stage> --profile <AWS_PROFILE>`. `test` deploys only from a clean HEAD;
  `demo` only from a clean HEAD tagged `demo-YYYYMMDD`. `destroy.sh` refuses `demo`.
- **Naming and tags.** Stacks are `Cdl-<stage>-<Name>`; physical names start with
  `cdl-<stage>`; every resource carries `Project=cdl`, `Stage=<stage>`, `Owner=<owner>`.
  CDK assertion tests enforce all three.
- **No account-level changes.** We never modify the bootstrap, other stacks, the API Gateway
  CloudWatch role or account-level S3 Block Public Access.
- **Network.** The Foundation VPC is isolated (2 AZs, no internet gateway, NAT gateway or
  interface endpoints), with flow logs and a default security group stripped of all rules.
- **Clean teardown.** Every log group is stage-owned with retention, including the one for
  CDK's restrict-default-security-group custom resource, whose role may write to that log group
  but not create log groups (otherwise its last Delete invocation re-creates the group after
  `cdk destroy`). `cdk destroy` of a dev stage leaves nothing behind.
- **Budget.** Each stage's Ops stack has a $100/month AWS Budget filtered by the cost
  allocation tags `Project=cdl` AND `Stage=<stage>`, alerting the stage's SNS alarm topic at
  50/80/100% of actual spend and 100% of forecast. The budget lives in the Ops stack (plan §6.2),
  so S12 can add the dashboard, alarms and anomaly monitor next to it.

## Consequences

- **Action outside our control:** a tag-filtered budget only sees spend once the payer
  (management) account activates `Project` and `Stage` as cost allocation tags. Until then the
  budget reports $0. Ask the account owners to activate them; do not work around it.
- Each stage's alarm topic is TLS-only but not KMS-encrypted: Budgets and CloudWatch alarms
  cannot publish to topics using the AWS-managed SNS key, and a customer-managed key would cost
  $1/month per stage for notifications that carry no library data.
- Dev stages are destroyed when idle (`npm run destroy -- --stage dev-<name>`).
- S13 replaces the SSO admin session with a scoped deploy role for routine deploys.
