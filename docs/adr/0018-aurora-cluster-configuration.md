# 0018. Aurora cluster configuration: pinned 17.9, Data API only, no secret rotation

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §4, §6.9, §6.10; slice S1)
- **Slice:** S1

## Context

ADR 0003 chose one Aurora PostgreSQL 17 Serverless v2 cluster per stage, reached through the
Data API. The plan leaves the exact engine version, network posture, secret handling and
cdk-nag findings to the implementation. The sandbox offers 17.4–17.11 (default 17.9); the
installed `aws-cdk-lib` names versions up to 17.9.

## Decision

- **Engine `aurora-postgresql` 17.9**, pinned in `infra/lib/stacks/data-stack.ts`, with
  `autoMinorVersionUpgrade: false` on the writer: minor upgrades are a code change, so the
  template and the running engine never disagree (an out-of-band upgrade makes later
  CloudFormation updates fail). The default cluster parameter group is used; no parameter
  overrides, no logical replication, no RDS Proxy (each would block auto-pause).
- **Serverless v2 at 0 ACU minimum**, maximum and auto-pause per stage (`dev`/`test` 0–2 ACU,
  600 s; `demo` 0–16 ACU and `share` 0–4 ACU, 3,600 s), one `db.serverless` writer and no
  readers. `demo` was 0–4 until 2026-11-04, when the 100k-500k load test raised its ceiling to
  16 (first in the console, then in `stages.ts`).
- **No network path in.** The cluster sits in the Foundation VPC's isolated subnets with a
  dedicated security group that has no ingress rules and no egress; the Data API is the only
  way in. IAM database authentication is off (the Data API authenticates with the secret).
- **Credentials:** a generated Secrets Manager secret `cdl-<stage>/aurora/admin` (user
  `cdl_admin`); only its ARN reaches function environments, and grants are scoped to that
  secret and the cluster ARN (`grantDataApiAccess`). S13 adds a read-only role for public-api.
- **No automatic secret rotation.** A rotation Lambda would have to run in the VPC with a route
  to Secrets Manager (an interface endpoint or NAT, about $7–33/month per AZ), which the no-NAT
  design avoids. The secret never leaves AWS and nothing outside the Data API reads it. Rotate by
  hand (or after adding an endpoint) if CU's policy requires it.
- **Removal:** `dev`/`test` clusters, secrets and subnet groups are deleted with the stack, with
  no final snapshot and no deletion protection; `demo` is retained, deletion-protected and its
  stack termination-protected, with 7-day backups.
- **No PostgreSQL log export yet.** Exporting `postgresql` logs makes RDS create
  `/aws/rds/cluster/<id>/postgresql`, a log group outside the stack that survives teardown; S12
  adds it with a stack-owned log group if needed.
- **cdk-nag acknowledgements**, each with this reasoning in code: `AwsSolutions-SMG4` (rotation),
  `AwsSolutions-RDS6` (IAM auth), `AwsSolutions-RDS11` (default port, unreachable), and
  `AwsSolutions-RDS10` (deletion protection) on non-demo stages only.

## Alternatives considered

- **Newest minor (17.11) via `AuroraPostgresEngineVersion.of()`** — possible, but 17.9 is the
  account default and a named CDK constant; move up deliberately with a tested change.
- **Hosted rotation** — needs VPC egress to Secrets Manager; see above.
- **A non-default port** — no security benefit when nothing can reach the port.

## Consequences

- The sandbox organization's SCP originally denied `rds:CreateDBInstance` in the sandbox account
  (the cluster was created, its writer refused). The project lead changed the policy on 2026-10-09;
  if a Data stack deploy fails with "explicit deny in a service control policy" on the writer,
  that exception has been lost.
- Minor-version upgrades are explicit commits that bump `AURORA_ENGINE_VERSION`.
- Without log export, slow-query analysis needs Performance Insights or a later S12 change.
- Revisit rotation if a VPC endpoint is ever added for another reason.
