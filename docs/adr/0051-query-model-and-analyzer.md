# 0051. One query model and one analyzer for every list search reads

- **Status:** Accepted; amended by [ADR 0054](0054-facets-v2.md) (document version 2: Facets v2,
  rebuilt the same way)
- **Date:** 2026-11-23
- **Deciders:** project lead (route (a), the coherent Postgres search layer, S0 → S1 → S2: board
  round 2 of the internal search-quality report, 2026-11-23); core team (the engineering inside the slice)
- **Slice:** S1 of the search layer (the internal search-quality report of 2026-11-20, §7), with K1 of
  the keyword report of 2026-10-28
- **Amends:** [ADR 0021](0021-public-api-search-and-reads.md) (query syntax, text analysis, the
  indexed fields), [ADR 0049](0049-transcript-search-and-moments.md) (the transcript tsquery)

## Context

CU's staff tested search on demo on 2026-11-20. The report traced most of what they saw to
search having no query model: every list read the search box its own way.

- **Two parsers.** Records ran `websearch_to_tsquery` with a prefix on the last word; the image
  list ran a regex (`searchTerms`) and embedded what was left. They disagreed: `- "Wilson Peak"`
  (a space after the minus) excluded Wilson Peak from the records and embedded it for the images.
- **`NOT` did not exist.** "not" is an English stop word, so `"Pike's Peak" NOT "Wilson Peak"`
  became `pike <2> peak & wilson <-> peak`: 0 keyword matches, and "not wilson peak" was
  embedded, so all 168 results were pictures led by Wilson Peak.
- **Curly quotes were not quotes.** `“Pikes Peak”` was no phrase; `“` and `”` were embedded as
  text (93 results instead of 137).
- **Possessives broke phrases.** PostgreSQL's parser splits "Pike's" into `pike` and `s`, and the
  stop word keeps its position: `"Pike's Peak"` was `pike <2> peak`, which misses every "Pikes
  Peak" (4 of the 12 records that mention it), and `"Pikes Peak"` missed the two "Pike's Peak".
- **The heading doubled quotes:** `180 results for “"Pikes Peak"”`.
- **Admin text was indexed (K1).** `physicalDescription/note` holds digitization provenance and
  audio encoding ("data rate: 128 kbps", "Digitized by …, 5/4/2006"): `rat` found 40 recordings.

The relevance kit (S0, `tests/relevance`) holds CU's searches over a fixture modelled on demo.

## Decision

1. **One parse** (`packages/db/src/search-query.ts`). `parseQuery` reads the box into a tree:
   words (all required), `"phrases"` in straight or curly quotes (an unclosed one runs to the
   end), `OR` (and websearch's `or`), `AND`, `NOT`, `-word`, `-"phrase"` and a lone `-` before a
   term, `( )` groups; NOT binds tightest, then AND, then OR. It never fails: misplaced operators
   and parentheses are ignored. Lowercase "and" and "not" stay words. From the one tree come:
   - the records' tsquery (`tsqueryOf`): `plainto_tsquery`/`phraseto_tsquery` per term, joined
     with `&&`, `||` and `!!`, every term a bound parameter;
   - the transcript windows' tsquery (`spoken`: each term also as Amazon Transcribe writes it,
     ADR 0050, now per term rather than for the whole box);
   - what snippets and transcript quotes highlight (`highlightQueryOf`: every word asked for,
     phrases word by word, nothing excluded);
   - the exclusions the image and meaning lists honour (`exclusionsOf`);
   - the embedded text (`embeddingTextOf`: the terms asked for, nothing under a NOT, no
     operators or quotes);
   - the query the results heading shows (`queryText`, returned as `query` by `GET /search`:
     `"Pike's Peak" NOT "Wilson Peak"`; the site curls its quotes and never wraps a quoted query
     in quotes again).
     Search as you type is unchanged in effect: the box's last token, when it is a word (or an
     open phrase) ending in a letter or digit and not excluded, also matches as a prefix (S4 of
     the layer replaced this with suggestions in public search: [ADR 0053](0053-whole-words-and-suggestions.md)). The staff works list shares `searchQuery`.
2. **One analyzer** (migration 0021). `cdl_normalize(text)` folds typographic quotes and
   apostrophes to straight ones and drops the possessive apostrophe (`'s` after a letter, at the
   end of a word): "Pike's", "Pike’s" and "Pikes" are one word. It runs at index time
   (`text_tsvector`, so records and transcript windows alike) and at query time (every term, and
   `cdl_prefix_tsquery` for prefixes). Other apostrophes stay: "O'Keeffe" is still `o` and
   `keeff`, so `Keeffe` finds it.
3. **Field hygiene (K1).** `rebuild_work_document` leaves `physicalDescription/note` out of the
   weight-D notes; extent and form stay. The record and the manifest still show it.
4. **Documents are rebuilt in chunks, not in the migration.** Rebuilding demo's ~500k documents
   in one statement would run past the Data API's 45 s per statement and the migrator's 5
   minutes, all inside drizzle's one migration transaction. `work_documents.search_version`
   says which analyzer built a document (`SEARCH_DOCUMENT_VERSION`, now 1; new and updated works
   get it at once). After migrating, the migrator rebuilds older documents 2,000 works a
   statement (about a second each), in work id order, for at most 3 minutes; the rest is
   rebuilt by `npm run search:rebuild -- --stage <stage>`, which invokes the migrator with
   `{ "rebuild": "documents" }` (3 minutes a call) until none are left. Transcript windows are
   re-analysed in the migration (`UPDATE content_chunks SET text = text`; a few thousand rows).
   **Expected run time on demo:** PGlite rebuilt 20,000 synthetic works at 0.38 ms a work (0.75 s
   a chunk); 500k works are 250 chunks, about 3-4 minutes of statements plus the Data API's round
   trips, so the deploy's migrator does most or all of it and `search:rebuild` one more call at
   most (call it 3-10 minutes in all, since Aurora's speed at its scaled ACU is not measured).
   Until a document is rebuilt it matches as before (the possessive phrase of a query then
   misses its old "Pike's").

## Alternatives considered

- **Keep `websearch_to_tsquery` and patch it** (map NOT to `-`, fold quotes first, strip
  apostrophes in the query only). Each list would still read the box its own way, the image
  list's text would still need its own parser, and possessives would still differ between the
  document and the query. The report's point was one model, not more patches.
- **Remove every apostrophe between letters** (the report's prototype). It also splits nothing
  for "O'Keeffe" (`okeeff`), so `Keeffe` would no longer find her; only the possessive breaks
  phrases.
- **Rebuild in the migration.** Fine for share, but demo's 500k documents do not fit the
  migrator's limits.
- **A rebuild on a schedule** (the outbox sweep). Automatic, but couples the read model's
  rebuild to an unrelated job; an explicit command after a deploy is easier to watch.

## Consequences

- NOT, `-` with or without a space, curly quotes and possessive phrases work on records and
  transcripts: on the kit, `"Pike's Peak"` 4 → 12 keyword matches, `NOT "Wilson Peak"` 0 → 12,
  OR 23 → 31, `"Longs Peak"` said as "Long’s Peak" in a film 0 → 1. Image matches still flood
  totals and the first page until S2 (ADR 0052).
- `rat`, `kbps`, digitization names and dates no longer match admin text.
- A later analyzer change raises `SEARCH_DOCUMENT_VERSION` and the function's version together
  and reuses the chunked rebuild.
- Every deploy of this migration on demo needs `npm run search:rebuild -- --stage demo` if the
  migrator's log says documents are left ("Work documents left to rebuild").
