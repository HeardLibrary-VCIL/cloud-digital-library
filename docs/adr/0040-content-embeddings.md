# 0040. Embed content images with Nova Multimodal Embeddings into pgvector

- **Status:** Accepted
- **Date:** 2026-10-27
- **Deciders:** project lead (2026-10-27: "Lets keep embedding metadata out of it. we can just do
  regular search on metadata + embedding search on content … I think we want postgres + pgvector
  and nova mme model"; board: "outbox, relay, and content embedder"); core team (table, guard, queue,
  backfill)
- **Slice:** S14a

## Context

The vector-search scout (2026-10-19, revised 10-27) measured the options on the demo works plus
366 Library of Congress records, with 278 images:

- **Images.** Text-to-image search found content no metadata mentions. "lion" and "a girl and
  her little dog" found the Oz book through its pages, and "a picture of a frog" found an actual
  frog cover.
- **Hybrid.** Keyword search over metadata plus image vectors, fused by Reciprocal Rank Fusion
  (RRF) in one SQL statement, put 11 of 11 visual queries in the top 10. Keyword alone managed 6.
- **Model.** Nova MME tied Cohere Embed v4 and Marengo 3.0 on photos at the lowest price
  ($0.00006 per image).
- **Input format.** No Bedrock embedding model accepts TIFF. The IIIF image function already
  renders any size of any pyramid on demand.

Metadata stays out of embeddings: it is searched as text (ADR 0021). Search with image results
is S14b; this decision covers producing and storing the vectors.

## Decision

- **Store:** `content_embeddings` in the stage's Aurora PostgreSQL (migration 0011, pgvector
  0.8.1). It has one row per (file set, page, chunk, kind, model) and cascades with its work and
  file set. The columns:
  - `embedding halfvec`: 2 bytes a dimension, no fixed dimension, so a later model fits the same
    column.
  - `content_hash`: what the vector was computed from.
  - `recipe`.
  - `error`: set when the input was refused. Exactly one of `embedding` and `error` is set.

  One partial HNSW index per model in use: `(embedding::halfvec(1024)) halfvec_cosine_ops WHERE
kind = 'image' AND model = 'nova-mme-1024'`. Search goes through `nearest_public_images(q, k)`,
  which joins `work_documents.is_public` and carries `SET hnsw.iterative_scan =
'relaxed_order'`. Filtered HNSW otherwise returns too few rows (2 of 40 measured), and the
  setting must ride on the function because the Data API resets sessions.

- **What is embedded:** complete access (`A`) file sets with `media_kind = 'image'`, a pyramid
  and a digest. The input (recipe `img-v1`) is the JPEG confined to 1,024 × 1,024 px, never
  upscaled, fetched from the IIIF Function URL with SigV4. The URL is `AWS_IAM`, so private
  works render too and nothing goes through CloudFront. Private works are embedded and filtered
  at query time.
  - IIIF 3 spells that size `!1024,1024`, but iiif-processor 8 answers it with 400 ("requires
    upscaling") when either side is under 1,024 px. On demo that was the 3000 × 750 panoramas
    (2026-10-27). So the request uses the file set's size: `1024,` for landscape, `,1024` for
    portrait, `max` when the image fits, and `!1024,1024` only when the size is unknown.
- **Model:** `amazon.nova-2-multimodal-embeddings-v1:0` with `GENERIC_INDEX`, synchronous
  InvokeModel. It started at 1,024 dimensions, row key `nova-mme-1024`. Since 2026-10-28 it runs
  at 3,072 (`nova-mme-3072`, migration 0014, chosen by `CDL_EMBEDDING_MODEL`), the model's
  largest size; see ADR 0041 for the reasons and the measurements.
- **Flow** (`cdl-<stage>-content-embedder`):
  1. The bus rule takes `work.changed` events with `change: file-set-added`.
  2. They go to an SQS queue: SSE-SQS, a 12-minute visibility timeout, and a DLQ after five
     receives, with an alarm.
  3. The function reads batches of ten and returns partial batch responses. Each instance
     embeds one image at a time; the queue's `maxConcurrency` is the stage's
     `contentEmbedderConcurrency`. It was 2 everywhere when Nova allowed 200 requests a minute.
     Since 2026-11-04 it is 14 on `demo` (2 elsewhere): the account's quota is 2,000 a minute
     (33/s), and the load test measured 2.7 images/s with 2 instances (1.8/s each, 0.48 s of
     work per image). At 14 that is ~25 images/s, at most ~29/s. `share` and dev stages use the
     same account and quota, so they stay at 2. Throttling is retried by the SDK (4 attempts),
     then by SQS. The other limits are far off: the IIIF function (unreserved, one render per
     embedder instance at a time), the account's 1,000 concurrent Lambdas, the Data API's 1,000
     requests a second and 500 concurrent requests (about 2 per image), and Aurora's 4-ACU
     ceiling, 16 on `demo` since the 100k load test (1.5-1.9 ACU at 2.7 images/s; the local upsert ran at 140-180 a second).
  4. For each file set: if the stored `content_hash` (recipe, model, master SHA-256) is current,
     nothing happens. Otherwise it fetches, embeds and upserts, guarded by `file_sets.sha256` so
     a vector of a replaced master is never stored.
  5. Bedrock `ValidationException`, IIIF 404 and IIIF 400 are refusals: stored as the row's
     `error` and not retried until the master changes. Everything else is retried by SQS.
- **Backfill:** `npm run embed:backfill -- --stage <s> [--dry-run] [--retry-refused]` invokes
  the same function with `{ backfill }`. It embeds every embeddable file set without a current
  row, 20 at a time, and continues itself asynchronously until done. The staleness check is the
  same hash computed in SQL.

## Alternatives considered

- **Embedding metadata.** The 10/19 experiment showed hybrid with metadata vectors scoring 0.96
  MRR against keyword's 0.31. The project lead chose ordinary search for metadata; it would be one
  more `kind` here if that ever changes.
- **A column on `works` or `file_sets`.** It is enough for one model and one image, but not for
  pages, a model change side by side, or recorded refusals.
- **Bedrock Knowledge Bases.** They take no TIFF, freshen through batch syncs rather than our
  events, return no works or facets, and a Managed KB is about $317 a month for 300k images.
- **S3 Vectors or OpenSearch.** They are not needed at this volume (5.3 KB per vector including
  the index; 300k images ≈ 1.6 GB). S3 Vectors stays the tripwire for corpus-wide page chunks.
- **Reading pyramids from S3 in the embedder.** That would need sharp and TIFF decoding in
  another function, while the IIIF function already does it.

## Consequences

- New images are searchable by content within about a minute of their ingest finishing. Images
  ingested earlier wait for the backfill.
- Costs: $0.00006 an image ($18 for 300k), plus the IIIF render and about 5.3 KB of Aurora
  storage each. Query embeddings for S14b are about $0.0000014 a search.
- A model change is a new `model` key, its own partial index and search function in a
  migration, and a backfill. Old rows go once search has switched.
- The SigV4 call to the Function URL and Bedrock access are exercised only on a deployed stage.
  The stage integration suite should check one embedded image after the first deploy.
- Page images and page text (`kind = 'page-text'`) reuse the table, the queue and the backfill
  in phase 3.
