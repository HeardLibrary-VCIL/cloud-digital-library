# 0053. Search matches whole words; headings are suggested while typing

- **Status:** Accepted; amended by [ADR 0054](0054-facets-v2.md) (places suggested as their own
  kind, each heading once in any spelling) and [ADR 0055](0055-suggestion-check-pinned-to-gin.md)
  (the read-time check through the facet GIN indexes; the refresh writes the difference)
- **Date:** 2026-11-23
- **Deciders:** project lead (call 4 of the internal search-quality report, answered (a) at the board: "while
  typing, a suggestion list with results on Enter"; "yes land it and start the next steps");
  core team (the suggestions table, its refresh and read-time check, ranking, the API and the combobox)
- **Slice:** S4 of the search layer (the internal search-quality report of 2026-11-20, §7), which is K2 of
  the keyword-search report of 2026-10-28 (§5.4, §6.2)
- **Amends:** [ADR 0021](0021-public-api-search-and-reads.md) (search as you type),
  [ADR 0046](0046-browse-facets-and-typing-searches.md) (as-you-type searches without facets) and
  [ADR 0051](0051-query-model-and-analyzer.md) (the last word as a prefix)

## Context

Since ADR 0021 the public search matched the last word of the box as a prefix and the site
searched a moment after each pause in typing. On demo's 500k works that fills results with
words that merely start like the one typed: `Orange Cat` read `orang & cat:*` and listed
catalogues, Catlett and cathedrals (65 keyword matches against 2 for whole words); `Folk` read
`folk:*` (folklore, folktale, Folkes: 148 against 113); `rat` matched "data rate" and `Pike's`
pikemen. The keyword-search report measured the alternative: whole words on Enter, and headings
of public works suggested while typing, which put the intended heading in the top 5 for 23 of 24
prefixes and suggested nothing for `rat`, `rate` or `susa`. The two must ship together: without
suggestions, typing a fragment would show nothing at all.

## Decision

1. **Whole words.** `GET /search` reads the box through the S1 parser (`parseQuery`) with no
   prefix anywhere (`tsqueryOf(…, { prefix: false })`, likewise the highlights and the transcript
   query); `wond` finds nothing, `wonder` finds "wonderful" and "Wonder Lake" by their stem, not
   "Wonderland". The rank is `ts_rank` of that query alone (the added rank "without prefixes" is
   gone: it was the same query). The staff works list keeps its search as you type
   (`searchQuery`, the last word also a prefix). Cursors of the prefix era are refused (their
   scope gained `words: whole`), as their ranks and matches differ.
2. **`search_suggestions` (migration 0022)**: one row per heading of public works: `kind`
   (`collection`, `subject`, `name`, `genre`, `title`), `value` (the facet filter: a subject,
   name or genre as it is filtered, a collection id; for a title, the title), `label`, `works`
   (public works with it), for a title its `work_ids` (at most 20), `words`
   (`to_tsvector('cdl_simple', cdl_normalize(label))`, generated, GIN-indexed) and
   `refreshed_at`. Headings over 500 characters (more than a filter takes) are left out.
3. **Refresh.** `refreshSearchSuggestions` replaces every row in one transaction (readers keep
   the old rows until it commits), from the public documents in one statement, under an advisory
   lock. It runs in the browse-facets refresher (ADR 0046) right after the browse counts, on the
   same work and membership changes from the bus and with the same skip when a later refresh
   already read a batch's changes, and in the migrator after every deploy. So suggestions trail
   edits by the refresher's 20 s window plus the refresh.
4. **Reading (`suggestHeadings`).** Each typed word, quotes, parentheses and operators left out,
   becomes a `cdl_simple` prefix (`cdl_prefix_tsquery`), all required, in any order: `little jack
r`, `pike’s pe`, `wizard of o`. Fewer than two letters or digits suggest nothing. The 24 best
   rows are ranked: headings that begin with the typed words first, then collection, subject and
   name, genre, title, then by works and label. Each is then **checked against the current
   documents**: a subject, name or genre must still be on a public document (the GIN facet
   arrays), a collection must still be published and public and list a public work (its current
   title is shown), a title must still be the title of one of its public works. The first 8 that
   pass are answered. So a heading whose works were made private after the last refresh is never
   shown, and no private or unpublished work's heading is ever written.
5. **`GET /api/v1/suggest?q=`**: anonymous like every Public API route (its content is public
   by construction, item 4), up to 8 `{ kind, label, value, works, workId }` (`workId` for a
   title held by one work), `Cache-Control: public, max-age=60` (CloudFront's `/api/v1/*`
   behaviour keys on the query string), under the Public API stage's throttle (50 rps, burst 100) with search, a route of its own in the HTTP API from the OpenAPI document. `q` is
   required and at most 500 characters (100 are read).
6. **The site.** Every site-wide search box (header, home, search page, not found; not a
   collection's own box) is an ARIA combobox with list autocomplete (the APG pattern): 350 ms
   after typing pauses it asks `GET /suggest` and lists the headings with their kind and works
   ("Folk (Music) · Subject · 7 works"); Down and Up move through them (wrapping) with
   `aria-activedescendant`, the focus staying in the input; Enter or a click chooses one, Escape
   closes the list, Tab or leaving the box closes it, and Enter with none chosen searches. A
   polite live region says how many suggestions there are. Choosing a subject, name, genre or
   collection starts a search filtered by it (`/search?f.subject=…`); a title opens its work, or,
   when several works share it, searches for it as a phrase. Nothing searches while typing any
   more, so the as-you-type machinery of ADR 0046 (hits first, facets a second later) is gone;
   `facets=false` stays for later pages. An API without `/suggest` (404) shows no list.

## Alternatives considered

- **Live results with prefixes on titles, names and subjects only, 3+ characters** (the reports'
  "AB prefix", call 4 (b)): fixes `rat` and `susa` but loses `little jack r` and `civil r`, and
  keeps results changing under the visitor's hands. Not chosen at the board.
- **Suggestions counted live per keystroke** (no table): facet values are in GIN arrays, not
  searchable by prefix; titles would need a scan or a new index on `work_documents`. A table
  refreshed with the browse counts is one statement per batch of changes and one GIN lookup per
  keystroke pause.
- **Trusting the table between refreshes**: a work made private would keep its title, subjects
  and names in suggestions for up to the refresh window. The read-time check costs a few indexed
  lookups and closes that.
- **Typos inside the prefix** (`yelows`): the one miss the report measured; an edit-distance
  match on the vocabulary is the refinement S6 ("did you mean") can bring.

## Consequences

- Kit (`tests/relevance`, `EXPECTED` now S4, `AFTER_S2` kept): Orange Cat 3 → 2 keyword matches
  (no "Orange grower's catalogue"), Folk 13 → 12 (no folktale), Folk music 12 → 11 and Music 18
  → 17 (no musician), Pike's 19 → 18 (no pikemen); every other search unchanged. `SUGGESTIONS`
  checks what typing CU's searches suggests on the fixture: `folk` → Folk (Music) first; `pike’s`
  and `pikes pe` → the Pikes Peak subjects; `wilson pe` → Wilson Peak; `rat` → nothing.
  `npm run search:relevance` prints the same suggestions for a stage.
- A heading can trail an edit by the refresher's window (a new heading appears, a renamed one
  changes, a minute later), never by a privacy change.
- At 500k works the table holds about one row per distinct public title plus the facet values;
  the refresh reads every public document once per batch of changes, and its time is logged
  (`Search suggestions refreshed … ms`) for the demo check.
- Measured on PGlite with 20,000 synthetic works (17,175 headings): the refresh 0.23 s; a
  suggestion 2-3 ms for two words or a rare prefix, 9 ms for `mo` (the prefixes that match the
  most rows cost the most). Scaled to demo's ~500k works, expect the refresh in seconds and short
  prefixes in tens to low hundreds of milliseconds, before CloudFront's 60 s cache; to be checked
  on share and demo (the refresher logs each refresh's time).
- The staff UI is unchanged: its works list still searches as staff type.
