# Search relevance kit

CU's searches of 2026-11-20 (Sarah's Pike's Peak and Emma's folk music notes) and their judgments,
as tests every change to search must keep green. It is slice S0 of the search layer: the
"S14-eval" kit ADR 0041 asked for.

| File                                             | What                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kit.ts`                                         | the searches, their judgments, the measures, `BASELINE` (before the search layer), `AFTER_S1`, `AFTER_S2`, `EXPECTED` (asserted: after S4), `SUGGESTIONS` (what typing suggests), the facet checks (`FACET_CHECKS`, `FACETS_EXPECTED`: S3) and the report's demo numbers |
| `fixture.ts`                                     | about 80 public works modelled on the demo records those searches found: the 12 that mention Pike's Peak, 19 Wilson Peak, 13 folk, and lookalikes                                                                                                                        |
| `concepts.ts`                                    | the fake embedding space: images and transcript windows near named concepts, queries pointing at the concepts their embedded text names                                                                                                                                  |
| `packages/public-api/test/relevance-kit.test.ts` | runs the kit through `GET /search` over PGlite (`npm test`)                                                                                                                                                                                                              |
| `scripts/search-relevance.ts`                    | runs CU's searches read-only against a deployed stage                                                                                                                                                                                                                    |

## Measures

Every page of a search is read. `total` is the response's; `keyword` counts works matched by a
keyword (in the record or in what is said) and `other` those matched only by an image or by meaning;
`relevant`, `relevantAt10` and `relevantAt24` count the judged-relevant works overall, in the first
10 and in the first 24 (one page of the site); `otherAt24` the image- or meaning-only works in the
first 24; `ranks` the positions of tracked works (the two photographs that depict Pike's Peak).

A judgment is what the report used: the work's text mentions the subject (`fixture.ts`'s
`fixtureText`: its MODS and what is said in it). The fake image model stands in for Nova: a query
naming a peak points at every mountain photograph, as Nova does on demo, and an embedded "wilson"
pulls Wilson Peak first. The kit drops the HNSW indexes in its database so nearest neighbours are
exact: on 80 nearly orthogonal fake vectors an HNSW graph falls apart differently on every build.

## Changing search

Run `npm test`. When a change moves a number on purpose, update `EXPECTED` (`KIT_PRINT=1 npx vitest
run --project public-api packages/public-api/test/relevance-kit.test.ts` prints what it measured)
and say why in the commit. `BASELINE` stays as measured on main at `b61543f`, and `AFTER_S1` and
`AFTER_S2` as those slices left it, so each slice shows what it changed. Every search is also read
in pages of 7, which must list the same works in the same order (cursors across the keyword and
similar bands). `later` names what the report's prototype reached that a later slice brings (S5
ranking). `SUGGESTIONS` (S4) are the first suggestions `GET /suggest` must give for
what is typed, from the fixture's headings.

The facet checks (S3, [ADR 0054](../../docs/adr/0054-facets-v2.md)) measure where one value sits
in one facet of a search: in the panel (`GET /search`, its position, the site showing the first 6)
or in the "more" dialog with a filter typed (`GET /search/facets/{facet}`). `FACETS_EXPECTED` holds
them: Pikes Peak (Colo.) in Place for the Pikes Peak searches, Audio and Video one click each, Folk
(Music) on Music.

## On a stage

```sh
npm run search:relevance -- --stage demo          # or --api https://<public-api>/api/v1; --json
```

It sends only `GET` requests to the anonymous Public API, as the public site does (first page 24
with facets, then pages of 100 without), reads the first 24 hits' records to judge them, and prints
each search's measures beside the report's numbers for demo, then the facet checks (a stage before
S3 has no `/search/facets`: printed as not served). Each search that embeds its query is
one Nova call, and the first request wakes a paused Aurora (it retries 502, 503 and 504 meanwhile).
