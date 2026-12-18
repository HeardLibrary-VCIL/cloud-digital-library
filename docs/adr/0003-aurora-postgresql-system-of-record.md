# 0003. Aurora PostgreSQL Serverless v2 (not DynamoDB) as the metadata system of record

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (board round 2), core team (build plan §4, §4a)
- **Slice:** S1

## Context

CDL's metadata workload is query-shaped, not key-shaped: ranked keyword search, facet counts,
ad-hoc staff filters, ordered many-to-many collection membership, unique accession numbers,
500-row CSV batch edits, and OAI-PMH harvesting by date range and set. DynamoDB was raised on
10/7 as an option. Full comparison: build plan §4a.

## Decision

We use **one Aurora PostgreSQL 17 Serverless v2 cluster per stage** as the system of record:

- min 0 ACU with auto-pause (dev/test max 2 ACU, demo max 16 since the 2026-11-04 load test, share max 4), one writer, encrypted, in the
  isolated subnets of the Foundation VPC;
- reached only through the **RDS Data API** and Secrets Manager, so Lambdas stay outside the VPC;
- **no RDS Proxy and no logical replication**, because either prevents auto-pause;
- every write is one transaction: optimistic version check, revision row, document rebuild and
  outbox row (plan §6.5).

## Alternatives considered

- **DynamoDB** — no full-text search or aggregation, so it really means DynamoDB + OpenSearch
  (≥$175/month floor and dual-write sync); transactions cap at 100 items / 4 MB; M:N,
  uniqueness and OAI date ranges each need extra GSIs or guard items. DynamoDB does win on
  latency and has no wake-up; it remains the right tool for operational state (sessions,
  idempotency keys) if we need that later.
- **Aurora DSQL** — no tsvector or vector types, jsonb not indexable, no triggers or PL/pgSQL,
  3,000-row transactions.
- **RDS on t4g** — always on, and the Data API excludes T classes, so Lambdas would need a VPC
  and a NAT gateway.

## Consequences

- Compute is $0 while paused; active development is about $6–18/month.
- Resume takes about 15 s (30 s+ after a day paused) against API Gateway's 30 s timeout: APIs
  return `503 + Retry-After`, the Data API client retries, and demos get a warm-up step.
- Data API limits apply: 1 MiB per response (paginate) and writer only.
- Revisit only if search moves to OpenSearch for other reasons, or scale exceeds one writer.
