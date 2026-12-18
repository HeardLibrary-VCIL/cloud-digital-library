# 0041. Search with image results: keyword and Nova MME image matches fused by rank

- **Status:** Accepted; the one fused, counted list superseded by
  [ADR 0052](0052-keyword-first-fusion-policy.md) (keyword matches first, images in their own band)
- **Date:** 2026-10-27
- **Deciders:** project lead (2026-10-27: "lets just go for s14b"; earlier "regular search on
  metadata + embedding search on content … postgres + pgvector and nova mme model"; the meeting
  ruled out re-rankers and LLM query expansion); core team (fusion, floor, limits, cursors)
- **Slice:** S14b

## Context

S14a (ADR 0040) stores a Nova Multimodal Embeddings vector for every finished access image, in
`content_embeddings`. On demo all 563 images have one. Public search (ADR 0021) matches records
only, by keyword. The scout measured fusing the two on the demo works: reciprocal rank fusion
(RRF) put 11 of 11 visual queries in the top 10, and 8 at #1. Keyword search alone managed 6 in
the top 10.

The Public API is anonymous. A query vector costs one Bedrock call, about $0.0000014 and one
request of the model's quota, so the API must bound what callers can spend.

## Decision

- **One ranked list behind `SearchPort`.** `SearchRequest.image` carries the query's vector and
  a similarity floor. `searchWorks` then fuses two ranked lists in its one SQL statement:
  - `lex` holds the keyword matches, ranked by `ts_rank` as before;
  - `vis` holds the image matches from `nearest_public_image_matches` (migration 0013). Every
    image above the floor counts, and a work ranks by its nearest one.

  The work's score is `1/(60 + keyword rank) + 1/(60 + image rank)`. The matches are the union
  of both lists; total, facets, sorts and keyset cursors are read from that union, unchanged. Each
  hit gets `match`: its keyword rank, its image rank, `imageFileSetId` (the image nearest to the
  query) and `images`, every one of its matching images, nearest first, with its similarity and
  its page in the work's manifest. That list holds at most 12; `imageCount` counts them all. The
  project lead asked for this on 2026-10-28: "if two pages of a work match, show both". The result
  gets `contentSearch`: `on`, `off` or `unavailable`. Without a vector the statement is the
  keyword search, unchanged.

- **Image matches are filtered before the limit.** `nearest_public_image_matches` (and its
  3,072-d twin) applies
  `is_public` and the search's facet and year filters, as JSON, inside the HNSW scan with
  iterative scans on. It returns the first 200 images that pass. A drill-down therefore keeps its
  own image matches, and private works never appear. 0012's one-image-per-work
  `nearest_public_image_works` stayed until the deployed code no longer called it; migration
  0015 dropped it and rewrote both functions so the planner uses the index (ADR 0043).
- **Query vectors.** Nova MME `IMAGE_RETRIEVAL` text embeddings of the query (`@cdl/events/nova`)
  are compared with the `GENERIC_INDEX` image vectors. The text embedded is the query without its
  excluded words (`-word`) and `or`, lowercased and cut to 200 characters. Metadata is never
  embedded, and no LLM sees the query.
- **Exclusions hold on both sides.** An image match whose record has an excluded word or phrase
  is left out, so "lion -wizard" does not bring the Wizard of Oz back by its picture (found live
  on demo, 2026-10-27).
- **Model: Nova MME at 3,072 dimensions** (project lead, 2026-10-28: "let's go ahead and update
  that"), the model's largest size. 3,072-d matched 18 of 18 known answers on demo, against 17
  at 1,024-d ("rat" → the rabbit book went from #3 to #1), and scored queries without an answer
  lower ("spreadsheet" 0.303 → 0.229). Details:
  - **Rows:** they sit beside the 1,024-d rows as `nova-mme-3072`, with their own partial HNSW
    index on `halfvec(3072)` (pgvector indexes `halfvec` up to 4,000 dimensions).
  - **Search function:** `nearest_public_image_matches_3072` (migration 0014). Each model has
    its own function so the planner uses its partial index.
  - **Switches:** `CDL_EMBEDDING_MODEL` on the embedder and `CDL_CONTENT_SEARCH` on the Public
    API both name `nova-mme-3072`.
  - **Backfill:** `npm run embed:backfill` embeds every image that has no current 3,072-d row.
  - **The 1,024-d rows stay** until 3,072-d is verified on a stage. Flipping both variables back
    to `nova-mme-1024` is then the rollback. Keeping them also follows expand/contract: the
    migrator runs before the new code. On demo they cost about 1 MB. A later migration deletes
    them and drops their index and functions. They freeze at the switch, so a rollback lacks
    images ingested after it.
- **Floor, per model**, set on demo's 563 public images with 18 queries that have known answers
  and 14 that have none (exact search), leaning to more results rather than none (project lead,
  2026-10-28). The floor was 0.30 until then: "girl" missed the Oz book, and "rats" and
  "mouse" missed the rabbit book.

  | 3,072-d floor | Known answers kept | Nonsense queries with results | Works they return |
  | ------------- | ------------------ | ----------------------------- | ----------------- |
  | 0.25          | 14 of 18           | 4 of 14                       | 5                 |
  | 0.23          | 16                 | 7                             | 15                |
  | 0.22          | 17                 | 8                             | 22                |
  | **0.21**      | **18**             | **9**                         | **28**            |
  | 0.20          | 18                 | 10                            | 35                |
  - **3,072-d: 0.21.** It is the lowest floor that still gains answers: it keeps all 18,
    among them "rat" (0.216) and "a busy city street" (0.227). Lower floors add only nonsense.
    The nonsense it lets through is mostly blank album pages and covers for generic queries
    ("an elephant" 6 works, "xyzzy" 5, "a blue car" 4). Through the API on a local copy of
    demo, 5 of 14 nonsense queries returned nothing.
  - **1,024-d: 0.24**, if the variables are flipped back. It keeps 16 of 18 answers; 7 nonsense
    queries return 17 works.

  The relevance kit (S14-eval) re-sets both.

- **Limits per execution environment** (`packages/public-api/src/query-vectors.ts`):

  | Limit                       | Value                                        |
  | --------------------------- | -------------------------------------------- |
  | Cache (least recently used) | 1,000 vectors                                |
  | Identical queries in flight | share one call                               |
  | Rate (token bucket)         | 5 calls a second, bursts of 20               |
  | Timeout                     | 1.5 s; 5 s for a cursor's page               |
  | Breaker                     | 30 s without calls after 3 failures in a row |
  | SDK retries                 | none                                         |

  Past a limit, the search answers keyword matches with `contentSearch: 'unavailable'`, cached
  for 10 s instead of 60. Before any of these limits apply:
  - the HTTP API throttle (50 requests a second, bursts of 100);
  - CloudFront's 60 s cache;
  - IAM, which allows the function `bedrock:InvokeModel` on the Nova MME model ARN only;
  - `CDL_CONTENT_SEARCH` (`nova-mme-3072`), whose removal switches image matching off.

  An execution environment answers one request at a time and a Nova call takes about 200 ms
  (measured live), so one environment rarely reaches its bucket: it mainly caps bursts. The
  global ceiling is the HTTP API throttle, at most 50 uncached queries a second:
  - **Cost:** about $0.25 an hour at worst (10 tokens a query at $0.135 per million).
  - **Quota:** 3,000 calls a minute would exceed Nova's account quota of 2,000 on-demand
    requests a minute, which the content embedder shares. Bedrock would then throttle; the
    breaker turns search to keyword matches, and the embedder's queue retries.

- **Cursors keep their ranking.** A cursor records whether its search matched images: its scope
  fingerprint includes `content: 'image'`.
  - A cursor of a search with image matches needs the same vector, so it waits up to 5 s for it.
    If the vector is still unavailable, the API answers `503 urn:cdl:problem:search-unavailable`
    with `Retry-After: 5`, rather than mix rankings.
  - A keyword cursor stays keyword only.
  - Cursors from before this change carry keyword scopes and stay valid.
- **The public site** shows the matching image, for example a book's page with the lion rather
  than its cover, and opens the work at that page. When several pages match, it lists them all
  under the hit as thumbnails ("3 matching pages", "+N" past 12), each opening the work at its
  page (`?page=`). A work found by its picture alone gets a "Matched by image" badge. The summary
  says "matched in records and images", or that matching by image is unavailable.

## Alternatives considered

- **Filter after the nearest-neighbour search,** calling `nearest_public_images` and then joining
  the filters. It is simpler, but a selective drill-down would lose its image matches.
- **A separate "visual matches" strip.** The scout found one list works, because keyword search
  returns only real matches and so never floods the fusion. A strip remains a UI option.
- **Weighting the image list, or a learned fusion.** That needs the relevance kit to tune it;
  plain RRF with k = 60 is what was measured.
- **Embedding the raw query.** "lion -cartoon" would pull toward cartoons.
- **No limits, relying on the API throttle.** That allows 50 Bedrock calls a second from any
  caller.

## Consequences

- Searches gain images. On the local copy of demo:
  - "lion", "a house flying in a tornado" and "a girl and her little dog" find the Oz book at
    #1, by its pages alone;
  - "deer", "donkeys", "rabbit", "geyser erupting" and "volcano" have their answer at #1;
  - "a car on a road" finds the album's car photos;
  - "xyzzy", "quantum computing" and "giraffe" find nothing.
  - Query embedding took about 250 ms from a laptop (cached after that); the fused statement
    took 7–37 ms on PGlite.
- Blank album pages still match a few generic queries ("letter", "spreadsheet"). Possible fixes
  are refusing near-uniform images at embed time, or a hubness correction. Both belong with the
  relevance kit.
- A query that mixes concepts with `or` embeds as one blend and gets few image matches; its
  keyword matches are unchanged.
- Total and facets now count image matches too, so a query can have results while no record
  mentions it.
- Deployed to demo on 2026-10-27 (tag `demo-20261027-6`). The first deploy failed at 0012, as
  Aurora's admin is not a superuser (fixed: 0012 loads pgvector first). Live, the queries above
  gave the same answers, private WPA-0007 never appeared, cursor pages matched one page, the
  query embedding took 180-700 ms and the search 21-60 ms. The keyword fallback was not forced
  live; `image-search.test.ts` and `query-vectors.test.ts` cover it, and
  `search-images.test.ts` covers the fusion on PGlite.
