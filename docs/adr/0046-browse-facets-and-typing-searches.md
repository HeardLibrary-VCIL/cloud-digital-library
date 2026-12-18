# 0046. Browse counts ahead of time; as-you-type searches without facets

- **Status:** Accepted; the site no longer searches as the visitor types (whole words and
  suggestions, [ADR 0053](0053-whole-words-and-suggestions.md)), so its as-you-type searches
  without facets are gone; the browse counts, the refresher (which now also refreshes the
  suggestions) and `facets=false` for later pages stay; amended by [ADR 0054](0054-facets-v2.md)
  (Place and Type counted, each value stored with its label)
- **Date:** 2026-11-05
- **Deciders:** project lead ("yeah fix the two small fixes and then start on A", at the 200k
  load-test checkpoint); core team (the counts table, the refresher, the parameter, the panel)
- **Slice:** load-test follow-up (internal load-test report §3.4, §7 item 3, §P4.5)

## Context

`searchWorks` answers every search with one statement: the matches, the page, the total and
five term facets plus decades, all counted over every match. Its cost follows the number of
matches, about 3-4 µs per matching work. On demo:

| Search (database time)      | 10k works | 100k works | 200k works | 500k (projected) |
| --------------------------- | --------: | ---------: | ---------: | ---------------: |
| Browse, no query (title)    |     80 ms |     570 ms |      1.2 s |             ~3 s |
| Browse, recently added      |         – |          – |      2.2 s |           ~5.5 s |
| `po` (as the visitor types) |         – |          – |     460 ms |           ~1.1 s |

`EXPLAIN ANALYZE` of the browse at 200k: materializing every public document (spilling to disk
at Aurora's 4 MB `work_mem`) and reading it once for the total and once per facet; the page itself
needs 3 ms through `work_documents_title_sort_idx`. Browsing is what the home page, the search
page without a query and every collection page do first. The site also searches as the visitor
types (a 350 ms pause), and each of those refreshes counted every facet of a broad prefix.

## Decision

### Browse counts ahead of time

- **Tables (migration 0018).** `browse_facets (scope, refreshed_at)` and
  `browse_facet_counts (scope, facet, value, count)`. A scope is `''` (every public work) or a
  collection id (its public members), for every collection a public document lists. Facets are
  `total`, the four term facets (their top `MAX_FACET_LIMIT` = 100 values, as many as a search may
  ask for), `collection` (every id) and `year` (every decade).
- **Reading.** A search without a query and without filters, or filtered by one collection only
  (`browseScopeOf`), takes its total and facets from the scope's rows, in the same statement; a
  scope without a `browse_facets` row is counted live there (a one-time filter, so only one side
  runs). Collections are named, and unlisted ones dropped, when the search reads them, so a
  rename or unpublish shows at once. Every other search counts live.
- **The page is read live**, through the documents' sort indexes: without a query the matches
  are no longer materialized, so `limit` stops the index scan. Migration 0018 adds the date sorts'
  indexes (`coalesce(year_start, year_end, 2147483647), title_sort, work_id` and its descending
  twin, partial on `is_public`) and `works (created_at, id)` for "recently added".
- **Refreshing (`refreshBrowseFacets`, `@cdl/db`).** One transaction: an advisory lock, then
  delete and count every scope again in one statement from the public documents, stamped with
  the statement's start. Readers keep the previous counts until it commits.
- **The refresher (`cdl-<stage>-browse-facets`, Api stack).** A bus rule sends `work.changed`
  (`updated`, `deleted`, `document-rebuilt`) and `collection.changed` (`member-added`,
  `member-removed`) to an encrypted SQS queue (dead letters after five receives, alarm). The event
  source gathers up to 1,000 messages for 20 s (`BROWSE_FACETS_WINDOW_SECONDS`), at most two
  batches at a time; a batch is one refresh, skipped when a refresh that started after its newest
  event (plus 1 s for clocks) already counted. A failed refresh reports the batch back. New works
  are never public, so `created` is left out; collection titles and visibility are read at search
  time. Nothing runs while nothing changes, so Aurora still pauses.
- **Deploys** refresh once after migrating (the migrator; a failure there is only logged).
  Writes that bypass the outbox (a scripted load straight into SQL) need a refresh by hand:
  `aws lambda invoke --function-name cdl-<stage>-browse-facets --payload '{}' /dev/stdout`.

### Counting in one pass

Live counts are one grouped pass over the matches for all term facets (keyed by facet number),
the total, and decades from each distinct span of decades; the refresh runs the same SQL
(`facetCountRows`) per scope. On demo at 200k this took two thirds of the time of a pass per
facet over text keys.

### `facets=false`

- `GET /search?facets=false` (Public API, `SearchRequest.facets`) counts only the total and sends
  every facet empty. On demo at 200k: `po` 440 → 150 ms, `american` 210 → 85 ms, `mou` 105 →
  39 ms.
- **The site** sends it while the visitor types: a typed refresh carries navigation state
  `{ typing: true }` (`useSearchRefinement`), and the search page asks for hits and total only.
  When the text has not changed for 1 s (`FACETS_SETTLE_MS`), it asks for the facets in a
  request of their own (`limit=1`); until then the panel keeps the counts it had, dimmed and
  `aria-busy`. "Show more" pages, "Recently added" and a work's "More from" send it too.
- An API without the parameter ignores it, so the site still works against one.

## Measured on demo at 200k works (2026-11-05, deploy `demo-20261105-2`)

Through CloudFront, cache bypassed, warm, `Server-Timing` search p50 (end to end in brackets):

| Search                                |            Before |                   After |
| ------------------------------------- | ----------------: | ----------------------: |
| Browse all works (title)              | 1,175 ms (1.24 s) |           34 ms (97 ms) |
| Home page browse (limit 1)            | 1,144 ms (1.24 s) |           24 ms (78 ms) |
| Browse, recently added                | 1,398 ms (1.46 s) |           24 ms (88 ms) |
| Browse `load-test-met` (161,815)      |   956 ms (1.02 s) |          30 ms (100 ms) |
| `american` (19k matches, with images) |            299 ms |                  309 ms |
| `po` while typing (43k, with images)  |            605 ms | 395 ms (`facets=false`) |
| `portrait of a woman` (with images)   |             56 ms |        67 ms (ADR 0045) |

`EXPLAIN ANALYZE` of the browse statement shows the live counting branch never executed and
the page read through `work_documents_title_sort_idx`, `work_documents_date_sort_idx` or
`works_created_at_idx`. A refresh of all 10 scopes took 2.8 s.

## Consequences

- **Browse counts trail writes:** by the outbox relay's latency, up to 20 s of batching and the
  refresh (2.4 s at 200k on demo, ~6 s expected at 500k), then up to 60 s of CloudFront cache:
  about 1.5 minutes at worst. The hits, their order and every searched or filtered count are live.
  A count may therefore differ by a few works from the hits for a while after a write.
- **During a bulk load** the refresher runs about every 20 s (two at most at once), each a full
  count; at 500k that is ~6 s of Aurora time per 20 s while the load runs, nothing after.
- **Searches with a query still count every match.** A broad word at 500k (`american`, ~73k
  matches) is expected near 0.5 s on the database with facets. Capped counting ("N+", facets over
  the first N matches by rank) would bound it; it is not built, pending the 500k measurements.
- Refresh SQL and live SQL share `facetCountRows`, and a test compares every browse, sort, page
  and facet limit counted both ways.

## Alternatives considered

- **Incremental counts in the write transaction** (a trigger on `work_documents`). Exact and
  immediate, but every write would update the same total row, serializing concurrent writers,
  and bulk publication rebuilds 500 documents per transaction.
- **A materialized view.** `REFRESH ... CONCURRENTLY` needs a unique index over the whole result
  and still recounts everything; it adds nothing over the table, and its refresh cannot be skipped.
- **A schedule** (refresh every minute). It would keep Aurora awake.
- **Only skipping facets while typing.** It leaves browsing, which every first visit does, at
  3 s at 500k.
