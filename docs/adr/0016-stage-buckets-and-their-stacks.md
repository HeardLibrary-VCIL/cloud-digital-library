# 0016. Stage buckets: one standard construct, data buckets in Data, the UI bucket in Edge

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team (build plan §6.1, §6.2, §6.10, §6.12; slice S3)
- **Slice:** S3

## Context

The plan lists five buckets per stage (`ingest`, `masters`, `derivatives`, `artifacts`, `ui`),
puts "S3 buckets" in the stateful Data stack and the UI deployment in the Edge stack, and asks
for Block Public Access, TLS-only, SSE-S3, lifecycle presets and the stage's removal policy. It
does not say where server access logs go or how the Edge stack's CloudFront origin access may
reach a bucket that lives in another stack.

## Decision

- **`CdlBucket`** (`infra/lib/constructs/cdl-bucket.ts`) is the only way the app creates
  buckets: name `cdl-<stage>-<purpose>-<account>`, Block Public Access, bucket-owner-enforced
  ownership (no ACLs), SSE-S3, TLS 1.2+ only, incomplete multipart uploads aborted after 7 days,
  the stage removal policy and (dev only) auto-delete of objects on stack deletion.
- **Data stack:** `access-logs` (target of every bucket's server access logs; expires with the
  stage's log retention, 14 or 30 days), `ingest` (objects expire after 30 days), `masters`
  (versioned; noncurrent versions expire after 30 days except on `demo`), `derivatives` (the IIIF
  source) and `artifacts`. Termination protection on `demo`.
- **Edge stack: the `ui` bucket.** CloudFront OAC needs a statement in the bucket's policy that
  names the distribution, and the distribution names the bucket; across two stacks that is a
  dependency cycle. The UI bucket holds only build output, so it lives with the distribution.
- **Server access logs without cross-stack policy edits.** The access-log bucket's policy has a
  single statement that lets `logging.s3.amazonaws.com` write for this account's
  `cdl-<stage>-*` buckets; each bucket sets its `LoggingConfiguration` on the L1. CDK's
  `serverAccessLogsBucket` would instead add one statement per source bucket to the log bucket's
  policy from the source bucket's stack, which is a cycle for the Edge stack.
- **Clean dev teardown.** Each stack's S3 auto-delete provider logs to a stage-owned log group
  and may not create log groups (the same pattern as the Foundation stack's custom resource,
  ADR 0009), so `cdk destroy` leaves no `/aws/lambda/...` group behind.

## Alternatives considered

- **All buckets in Data, OAC policy written by hand in Data** — would need the distribution ID
  in the Data stack before the distribution exists.
- **A separate Storage stack** — the plan already names Data as the stateful stack; one more
  stack adds ordering without isolating anything.
- **No server access logs** — cheap to keep, and they are the audit trail for masters.

## Consequences

- S1 adds Aurora and S4 the Cognito pool to the same Data stack; S5a adds CORS to `ingest` for
  presigned browser uploads; S8 deploys the UI into `ui`.
- `test` stages delete buckets on stack deletion but do not empty them, so destroying `test`
  requires emptying its buckets first (by design: no automatic data deletion outside dev).
