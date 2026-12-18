# 0021. Public API: anonymous search and reads on `work_documents`, behind a SearchPort and CloudFront

- **Status:** Accepted; query syntax, text analysis and the indexed fields amended by
  [ADR 0051](0051-query-model-and-analyzer.md); search as you type replaced by whole words and
  suggestions by [ADR 0053](0053-whole-words-and-suggestions.md) (the staff works list keeps it)
- **Date:** 2026-10-09
- **Deciders:** core team (build plan §4, §6.1, §6.4–§6.6, §6.8, §6.10; slice S6)
- **Slice:** S6

## Context

ADR 0004 chose PostgreSQL full-text search with facet arrays and a `SearchPort` seam, and ADR
0020 built the `work_documents` read model in SQL and left search tuning to S6. The plan fixes
the surface (`GET /search?q&f.subject&f.collection&f.year&cursor`, public work and collection
reads, `GET /health` without a database call, anonymous and cached: search 60 s), the
throttle (50 rps, burst 100) and the done-when (ranking tests, a 10k-work p95 benchmark, only
public works visible). It leaves open the query semantics, how text is analysed, what "public"
means for collections, cursor format, caching and CORS details, the benchmark budget, and
how works get published at all (S4 has no way to publish a work).

## Decision

**Visibility.** A work is public when it is `published` and `visibility = 'public'`
(`work_documents.is_public`); a collection when it is published and public. Every search
predicate, count and facet includes `is_public`. Private, institution, unpublished and
missing works or collections all answer the same 404. Collection names and visibility are
read **fresh** from `collections` (in hits, facets and work reads), not from the document, so
a collection renamed or hidden before S11's cascade never shows stale or private data.

**Publishing.** `PATCH /api/admin/v1/works/{id}` accepts `published` (editor; If-Match;
revision, document and outbox as for every write). The plan's `POST /works/{id}:publish` is
not used: HTTP API path variables must span a whole path segment, so `{id}:publish` cannot be
routed, and collections already publish the same way. `POST /works` still creates
unpublished works.

**Text analysis** (migration 0005). Two text search configurations: `cdl_english`
(unaccent, then English stemming) for text and `cdl_simple` (unaccent, no stemming) for
identifiers, which are indexed under both so `COU-PH-0001` and `cou-letters` match as typed.
Weights: A titles and accession number; B names, subjects, genres; C abstracts, places,
publishers, related items and collection titles; D notes, physical description, identifiers.
Ranking is `ts_rank(search, query, 1)` (length-normalized) with ties by id. Queries use
`websearch_to_tsquery` (words AND, `"phrases"`, `or`, `-exclude`); stop words are dropped,
so a query of only stop words matches nothing unless its last one is a prefix (below).

**Search as you type** (migration 0008, `searchQuery`, shared with the staff works list). The
last word also matches as a prefix (`wond` finds "wonderful"), unless it ends in punctuation
(a closed phrase), is excluded or is `or`: `ts_rewrite` replaces it in the
`websearch_to_tsquery` with its `:*` forms under both configurations, so phrases and `or`
keep their meaning and the input never reaches tsquery syntax unquoted. Stems alone would
lose fragments past the stem (`wonderf` is no prefix of `wonder`), so text is indexed under
both configurations, each word's stem and as-written forms sharing a position (phrases match
either; shared lexemes are stored once; stop words are kept as written, so `wizard of` still
finds "Wizard of Oz" mid-typing). The rank adds the query's rank without prefixes, so
whole-word matches come first (`ts_rank` counts a word and its prefix as one). Not `pg_trgm`: prefixes need only the
existing GIN index, while mid-word and typo matching would need another extension and index,
and no requirement asks for them.

**Facets and filters.** Term facets (subject, name, genre, language, collection) count all
matches, most frequent first, top `facetLimit` (20, at most 100); repeated `f.*` values all
apply (AND, drill-down), via `@>` on the GIN-indexed arrays. `f.year` (`1898` or
`1890-1899`) matches works whose year range overlaps it; an open end (null) is unbounded, and
works with no year never match. The year facet counts each decade a work's range overlaps;
works whose range spans more than ten decades are left out of it (they would land in every
bucket) but still filter.

**Sorting and cursors.** `sort=relevance` (default with `q`) or `title` (default without; a
new `title_sort` column: primary title without its non-sorting article, unaccented, lowercase,
no leading punctuation, indexed with `work_id` for public rows). Keyset pagination: the cursor
is opaque base64url JSON with a version, the last sort key (the float4 rank as PostgreSQL
prints it, which round-trips exactly, or the title key) and id, plus a fingerprint of the
normalized search (`q`, sorted filters, sort). A cursor from another search, or a forged one,
is a 400; changing `limit` between pages is allowed.

Three more sorts came with the public site (slice B1, 2026-10-10), none of them needing a
migration: `date` (earliest first by `coalesce(year_start, year_end)`), `-date` (latest first
by `coalesce(year_end, year_start)`), both with undated works last and ties by title (the key
is a JSON array of year key and title key), and `recent` (most recently catalogued first:
`works.created_at`, joined only for this sort, then id descending). They sort the
materialized matches in memory, as `title` with a query already does.

**Hits** carry what result cards show: `creators` and `genres` (the record's names and genres
in catalogued order, once each, so each is a ready `f.name` / `f.genre` value) and `snippet`,
`ts_headline` over the abstracts with the query (up to 35 words; the start of the abstracts
without `q`), returned as plain text with `[start, end)` highlight ranges in UTF-16 code units
and `…` where it was cut. The match marks are private-use characters removed from the text
first, so the API never returns markup for clients to sanitize. Only the page's hits are
headlined. The language facet's labels are English names (`Intl.DisplayNames`, as in IIIF
manifests); values stay ISO 639-2/B codes.

**Collections** for the public site: `thumbnailFileSetIds` (up to four IIIF images from public
works, the representative work's first, then members in collection order, each work's image
being its manifest thumbnail), `GET /collections?featured=true|false` (its own cursor scope),
and `GET /collections/{id}` accepting a slug as well as an id (a UUID-shaped value is read as
an id). The site feature-detects each addition in the API document, so it works without them.

**One statement per search.** The Postgres adapter runs one SQL statement per request (one
Data API round trip): a materialized `matches` CTE, then the page, the total and every facet
from it, returned as one JSON text value (the same shape from PGlite and the Data API).

**SearchPort.** `SearchPort.search(request) → { sort, total, hits, facets, next }` lives in
`@cdl/db` next to its PostgreSQL implementation (`postgresSearch`); the Public API receives
the port, not SQL. An OpenSearch adapter fed from the outbox can implement the same interface.

**API and edge.** `packages/public-api` is one Hono app (`/api/v1`) on its own 1 GB, 29 s
Lambda; `npm run emit-openapi -w @cdl/public-api` writes `openapi/public.json` (diff-checked),
and the Api stack creates one anonymous HTTP API route per operation (shared builder with the
Admin API, `PublicHttpApi`), throttled 50 rps / burst 100. CloudFront serves `/api/v1/*` from
the HTTP API over HTTPS (Host header not forwarded) with a cache policy keyed on the whole
query string that honours the API's `Cache-Control` (60 s default, 5 min maximum). Responses
send `public, max-age=60` (search, reads and their 4xx answers), `no-store` for 5xx, 503 and
`/health`. A response headers policy adds the security headers and open CORS
(`Access-Control-Allow-Origin: *`, GET/HEAD/OPTIONS, `Server-Timing` exposed) at the edge,
so cached responses carry them; the HTTP API also answers CORS preflights for direct callers.
`/search` reports its time as `Server-Timing: search;dur=<ms>`. While Aurora resumes the
handler retries for 20 s, then answers 503 with `Retry-After: 15`.

**Benchmark.** `@cdl/db/synthetic` seeds a corpus in SQL, deterministic for a given run
prefix (skewed vocabularies, ~85% public, 10 collections). Budgets on 10,000 works: search time (`Server-Timing`) p95 under
300 ms and whole requests from the test client p95 under 1,000 ms on a deployed stage
(`tests/integration/search-benchmark.test.ts`, HTTP API directly so CloudFront does not cache);
locally a PGlite run in `verify` guards regressions with a 500 ms p95 bound
(`npm run bench:search -w @cdl/db` prints figures). Measured on 2026-10-09 with the 18-query
mix × 5 rounds: on `dev-s6` (Aurora 0–2 ACU, Data API) search p50 23 ms, **p95 71 ms**, max
166 ms, and whole requests p50 72 ms, **p95 122 ms** (two runs: 71.2/71.3 ms and 115/122 ms);
on PGlite locally p95 ≈ 47 ms. The mix gained two prefix queries (`mo`, `rocky mount`) with
search as you type; PGlite p95 with them ≈ 39 ms (2026-10-10). B1 added three sorted queries
(`date` and `recent` over every public work, `-date` with `q`) and the hit fields: PGlite p95
≈ 55 ms (23 queries × 5 rounds), set by the full-corpus browses; the hit fields cost about
4 ms per 20-hit page (2026-10-10).

## Alternatives considered

- **OR within a facet (disjunctive facets)** — friendlier for multi-select UIs, but needs one
  count per facet with its own filter left out; drill-down (AND) is one pass and what the plan
  describes. Revisit with the public UI (S17).
- **`ts_rank_cd` or custom weights** — cover density rewards proximity at a higher cost per
  row; the default weights with length normalization already rank title > subject > abstract
  > note as the tests require. Tune with real CU records and queries.
- **Treating stop-word-only queries as browse** — surprising ("the" returning everything)
  and it would change the default sort under the user.
- **Collections from the document** — no extra join, but stale until S11 and able to name a
  collection that has since been hidden.
- **A `facet_decades` column** — faster facet counts, but another derived column to keep
  in step; generating decades at query time costs little at CU's scale.
- **CORS in the Lambda** — CloudFront caches without regard to `Origin`, so a response cached
  for a same-origin request would lack the header; the edge policy avoids that.
- **Blocking direct execute-api access** — HTTP APIs have no resource policies; a secret
  header from CloudFront would need a Lambda authorizer or a handler check. The API is public
  and throttled either way.

## Consequences

- Public reads and search are live as soon as works are published with `visibility: public`;
  the admin UI (S8) gets a publish toggle on the existing PATCH.
- S7 (manifests) and S10 (OAI-PMH) add routes to the same app and document; S7 decides the
  forwarded-host base URL for absolute IIIF ids (the edge does not yet forward it here; S7
  did so for `/api/v1/iiif/*`, ADR 0022).
- S11's cascade still matters for search: a renamed collection's title is in its members'
  `search` vectors (weight C) until they are rebuilt; hits and facets already show it fresh.
- S13 swaps the shared database secret for a read-only role on the public-api function.
- Revisit for relevance tuning or multilingual analyzers beyond English stemming (move behind
  the same `SearchPort` to OpenSearch), or if 10k-scale p95 drifts past the budget.
