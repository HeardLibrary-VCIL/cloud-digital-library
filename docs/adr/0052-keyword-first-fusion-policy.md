# 0052. Keyword matches first and counted; image and meaning matches in their own band

- **Status:** Accepted
- **Date:** 2026-11-23
- **Deciders:** project lead (call 2 of the internal search-quality report, answered (a) at board round 2,
  2026-11-23: "keyword results first; picture and meaning matches in their own labelled band,
  not counted in totals or facets, none for quoted or boolean searches"); core team (the ranking
  inside each band, cursors, the API and site shape)
- **Slice:** S2 of the search layer (the internal search-quality report of 2026-11-20, §7)
- **Supersedes:** the one fused list of [ADR 0041](0041-search-with-image-results.md) and of
  [ADR 0049](0049-transcript-search-and-moments.md) (decision 2's fusion of the meaning list)

## Context

ADR 0041 fused the keyword matches and the 200 nearest images 1:1 by reciprocal rank and counted
both in `total` and every facet, with an image floor of 0.21 set on demo's 563 images. On demo's
~500k images the 200 nearest always clear it (0.32-0.58 for CU's Pike's Peak searches), so every
search brought ~140-200 image-only works: "Pikes Peak" was 182 results for the 12 records that
mention it, half of the first page other Colorado peaks; "OR shows fewer"; `Pike's` with
Mountains--Colorado was 120 pictures and no record; folk searches were music in general, and the
facets counted the pictures. The report measured the policies on demo (§4.2): only keyword
first, then the pictures, uncounted (F1a), kept every relevant keyword hit first and still showed
the pictures for visual searches (Orange Cat); ordering keyword hits by their image rank as well
(F1) let lookalike photographs outrank 10 of the 12 Pike's Peak records.

## Decision

1. **Two bands, in one list.** With query vectors a search lists, in this order:
   - **keyword** (`band: "keyword"`): works whose record or whose transcript has the query's words.
     Ranked by keyword: the record's ts_rank, or, when what is said matches too, the reciprocal
     ranks of the record and transcript keyword lists (as before). An image or meaning rank only
     breaks ties between equal keyword ranks.
   - **similar** (`band: "similar"`): works matched only by their images or by the meaning of what
     is said, ranked by the reciprocal ranks of those lists.
     Each band keeps the sort's order (title, date and recent sort within each band).
2. **Honest counts.** `total` and every facet count the keyword band only; `similarTotal` counts
   the other. A search whose words match no record shows the similar band alone (`total` 0).
3. **No band for a phrase or an operator.** Only a search of plain words (no quotes, AND, OR, NOT,
   `-`, parentheses; `isPlainQuery`) is embedded and matched by image and meaning; any other asks
   for records that say exactly that. The API does not embed it (no Nova call) and answers
   `contentSearch: "off"`. Transcript keyword matches still come for every search.
4. **Cursors per band.** A banded page's keyset key is a JSON array that begins with the band
   (relevance: band, rank, tie), so a cursor continues within its band and then into the next;
   pages of any size list the same works in the same order (the kit checks it at 7 a page). The
   API's cursor scope for searches with vectors is new (`bands`), so a cursor of the old fused
   ranking is refused (400) rather than misread.
5. **The site** heads the results with the keyword count ("12 results for “Pikes Peak”", or "No
   records mention “Pike's”"), then shows the band under its own heading: "Looks like “Pikes
   Peak”" (pictures), "Sounds like" (meaning only) or "Looks or sounds like", with how many and
   that their records do not mention it and they are not counted above.
6. **Floors stay** (images 0.21 at 3,072-d, transcripts 0.50). The report asked to re-set them
   from the kit at 500k; the kit's fixture has no real vectors, and with the band labelled and
   uncounted a low floor no longer inflates totals or facets. `npm run search:relevance -- --stage
demo` prints each search's image-only similarity range for when judged image relevance on demo
   is available.

## Alternatives considered

- **The standard recipe** (call 2 (c): one list, RRF weighted 0.7/0.3, each list capped at 20,
  total = that union). Measured nearly the same top 10 on CU's searches, but counts stay mixed
  and capped, which is harder to explain to library staff than "12 records mention it; 33 more
  look like it". Not chosen by the project lead.
- **Images only when keywords find fewer than ~10** (call 2 (b), F2). Hides the pictures exactly
  for visual searches with a few weak keyword hits (Orange Cat).
- **Keyword hits ordered with their image rank** (F1). Lets lookalikes with a picture outrank
  relevant records without one (specimens, recordings).
- **Two separate lists with their own cursors.** The site would page two lists and the API's
  contract would double; one list with the band in each hit and in the key gives the same
  stable paging.

## Consequences

- On the kit (EXPECTED in `tests/relevance/kit.ts`, the report's F1a numbers): every Pikes Peak
  spelling 45 → 12 results, 10 relevant in the first 10, the 33 lookalike peaks labelled after
  them; quoted, AND, NOT and minus searches no band at all; OR 31 · 10 · 24; Pike's with
  Mountains--Colorado 0 results and 22 pictures; "Folk music" 8 · 8 · 8, Folk music 12 · 8 · 9.
- Facets reflect what the records say: a Mountains--Colorado facet no longer counts pictures.
- Boolean and quoted searches cost no Nova call.
- Ranking within the keyword band (minimum-should-match, phrase bonuses: S5), facets v2 (S3),
  suggestions (S4) and did-you-mean (S6) build on this.
- Demo's transcripts (55 h planned) need this policy too: their meaning matches land in the band.
