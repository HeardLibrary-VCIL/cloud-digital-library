# 0004. PostgreSQL full-text search and facets, no OpenSearch in the PoC

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** project lead (PoC v2 round 1), core team (build plan §4)
- **Slice:** S6

## Context

Search and facets are core to the product. OpenSearch Serverless has a floor of at least
1 OCU (≈$175/month, ≈$350 with standby); a provisioned t3.small.search domain is ≈$26/month
always on. CU's Sep 18 notes mention OpenSearch for vector search.

## Decision

We implement search in PostgreSQL: a `work_documents` read model with a weighted `tsvector`
(GIN index), `websearch_to_tsquery` and `ts_rank`, facet `text[]` columns counted with
`GROUP BY unnest(...)`, and keyset cursors. Search sits behind a `SearchPort` interface so an
OpenSearch adapter can later be fed from the outbox without changing the APIs.

## Consequences

- $0 extra cost and no second store to keep in sync.
- S6 must benchmark p95 latency on 10k synthetic works.
- CU must be told that the PoC does not use OpenSearch (open item in plan §5).
- Revisit if relevance tuning, multilingual analyzers or scale outgrow Postgres FTS; the
  `SearchPort` + outbox seam keeps that move cheap.
