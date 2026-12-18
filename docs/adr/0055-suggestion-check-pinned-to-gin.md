# 0055. Suggestions at 500k: the check reads the facet GIN indexes; the refresh writes the difference

- **Status:** Accepted
- **Date:** 2026-11-23
- **Deciders:** project lead ("yes land it and start the next steps. deploy to demo after"); core team (the
  function, its settings, the plan tests, the slice, the difference refresh)
- **Slice:** deploy of the search layer and the video demo to share and demo (S0-S4)
- **Amends:** [ADR 0053](0053-whole-words-and-suggestions.md) (the read-time check and the
  refresh; what a suggestion is and how it is ranked are unchanged)

## Context

Three defects of ADR 0053 showed only on Aurora; PGlite, where the tests run, has neither the
Data API nor demo's size.

**The refresh failed on every stage.** After the deploy of `share-20261123` the migrator logged
`Search suggestions refresh failed`: the title slice `(array_agg(…))[1:20]` reached the Data API,
which reads `:20` as a named parameter (`Cannot find parameter: 20`), so `search_suggestions`
stayed empty and `/suggest` listed nothing. On share's Data API `[1:2]` fails and `[1 : 2]` works;
single-quoted literals and `--` comments are not scanned for parameters, dollar-quoted bodies are.

**Suggestions took seconds on demo.** With 500,323 public documents (238,570 headings) a
CloudFront miss of `/suggest` took 1-17 s (median 3.1 s): `fol` 17 s, `sm` 14 s, `pik` 8 s. The
check that each of the 24 best candidates is still on a public document,
`exists (… d.facet_names @> array[facet_key(s.value)])`, has a value the planner only learns per
candidate, so it estimates 2,524 matching documents and reads `work_documents` in order,
expecting to stop after a few hundred rows; for a heading on a handful of documents it reads most
of the table (for `fol` the name check ran 32 times at ~0.5 s each: the filter is evaluated twice).
With `enable_seqscan` off alone, the generic plan reads the partial index
`work_documents_public_idx` in order instead: the same rows by another path. With
`enable_indexscan` off as well, what is left is the bitmap scan of the facet's GIN index (1.1 ms
for the rarest heading). [ADR 0048](0048-image-search-pinned-to-index.md) met the same kind of
trap in the image search.

**The refresh timed out once the table was full.** The first refresh on demo, into an empty
table, wrote 238,570 headings in 12 s. The next (after the deploy of 0024, nothing changed)
deleted them all and wrote them again in one statement, which ran into the Data API's 45 s: it
failed at about 49 s five times that afternoon (the migrator, the same statement rolled back by
hand, the refresher three times) and got through once (59 s with the wait for the lock). So the
table mostly stayed as it was after a change: new headings not suggested (removed ones were
still dropped by the read-time check).

## Decision

1. The title slice is written `[1 : n]` (`f7e39d0`). A test sends `searchWorks`, `facetValues`,
   `suggestHeadings` and both refreshes through a mocked Data API client and requires every
   `:name` outside literals and comments to be a parameter the statement binds.
2. Migration 0024 adds `public_document_has_heading(kind, value)`, the read-time check for a
   subject, place, name or genre (by `facet_key`, ADR 0054) or a collection, run with
   `enable_seqscan = off` and `enable_indexscan = off` (a function with a `SET` clause is not
   inlined, so the settings hold for its statement only). `suggestHeadings` calls it for those
   kinds (a collection must still be published and public too); a title's check still reads its
   works by id. What is suggested, in which order, and when a heading is dropped are unchanged.
3. `refreshSearchSuggestions` writes the difference, still in one statement of one transaction:
   it deletes headings no public document has, inserts new ones, and updates a row only when
   its label, works or title works changed (`on conflict … do update … where … is distinct
from`), and returns `written` and `removed` with `headings`. `refreshed_at` is now when the
   refresh that last added or changed a row started; a refresh that changes nothing writes no
   row, so the refresher's skip (a later refresh already read the changes) does not apply after
   it and the next refresh runs, writing nothing too.

## Consequences

- On demo, inside a transaction that was rolled back, the new statement took 4-228 ms for the
  13 prefixes that had taken 1-17 s, with no sequential scan of `work_documents`: `fol` 123 ms,
  `sm` 76 ms, `pik` 43 ms, `pikes pe` 17 ms (cold pages included). After `demo-20261123-2`, a
  CloudFront miss of `/suggest` for the same 26 URLs took a median of 160 ms end to end (p90
  258 ms; 1.4 s for the first, a cold Lambda), against 3.1 s (p90 14 s) before.
- The plan tests (PGlite, statistics scaled to 500k, costs that favour reading in order, a
  generic plan) show the inline check reading every document in order and the function reading
  each facet's GIN index.
- While documents of two `search_version`s coexist (the ~20 minutes `npm run search:rebuild`
  takes on demo after a migration that changes them), the refresh can fail on a duplicate
  heading (a raw value of an old document and the key of a new one with the same spelling); the
  table keeps its previous rows, and the refresh that follows the last rebuild succeeds (on demo
  12 s for 238,570 headings).
- On demo, rolled back: the difference took 11.4 s with nothing changed and 17.1 s with all
  238,570 rows changed (their counts bumped first), against about 45-49 s for deleting and
  writing every row again. After `demo-20261123-3` the migrator's refresh took 10.7 s (238,606
  headings, 0 written, 0 removed).
