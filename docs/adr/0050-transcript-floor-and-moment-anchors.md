# 0050. Transcript floor 0.50; moments open where the query's words are said

- **Status:** Accepted
- **Date:** 2026-11-20
- **Deciders:** core team (slice S4's test run on the `share` stage; the demo plan's acceptance test:
  every demo query finds its film in the top 3, the moment within ±15 s)
- **Amends:** [ADR 0049](0049-transcript-search-and-moments.md) decisions 1 (the floor) and 5
  (where a moment opens)

## Context

S4 ran the video demo on `share`: the four narrated films of `demo/video/` transcribed (batch A),
49 windows of `av-60s-v1` with 1,024-d vectors, the silent film not (batch B). With ADR 0049 as
built, all 16 demo queries found their film first, but:

- **The floor matched everything.** Any English query scores 0.40-0.47 against narration windows
  (Nova MME `TEXT_RETRIEVAL` against `GENERIC_INDEX`), so at 0.35 17 of 20 queries with no answer
  in the films ("chocolate cake recipe", "quantum computing") returned 61 films in all, each
  "Matched in transcript", and every demo query listed all four films.
- **Moments opened too early.** A keyword moment opened at the first query word said in the
  window: "rejected for bad teeth" at an earlier "teeth" (1:30, the phrase is at 1:54). A meaning
  moment opened 1 s before its 45-75 s window: "brushing alone does not prevent cavities" at
  7:00 for 7:37. Seven of the 16 first moments were more than 15 s off.
- **Three queries missed words Transcribe wrote differently.** It writes "2200" (no separator
  below 10,000), "Roger, 0 G and I feel fine" and "single point release harness". So the
  queries `2,200 pounds`, `zero G and I feel fine` (Glenn's words, the demo script's live query)
  and `single-point release harness` (a hyphenated query needs the compound word) matched by
  meaning only, at 0.40-0.51, under any floor that leaves out the no-answer queries.
- **A latent bug:** the word position of a mark was counted by splitting on `'\s+'` written in a
  `sql` template literal, which arrives as `'s+'`; the fallback (the first word spelled as the
  marked one) hid it.

The calibration (per-query similarities, the floor sweep, the per-query table) is in the S4 run
report kept outside the repository.

## Decision

1. **`TRANSCRIPT_MATCH_FLOORS['nova-mme-1024']` is 0.50.** Every answer the words alone miss scores
   0.577-0.745; 2 of the 20 no-answer queries still return 3 films ("stock market crash" 0.527,
   "Theodore Roosevelt speech" 0.544). This leans to more results, as the image floors do
   (ADR 0041); 0.55 drops all 20 but keeps only 0.03 under the weakest paraphrase.
2. **What is said is also matched as Transcribe writes it.** `transcriptSearchQuery(q)` ORs the
   search box's tsquery with that of `transcriptQueryText(q)`: hyphens between letters become
   spaces, thousands separators go, and the number words zero to ten become digits. Records keep
   `searchQuery` unchanged.
3. **A moment opens at the first word of the 8 s (`MOMENT_CLUSTER_MS`) that say the most
   different words of the query**, for a match by meaning too when its window says any (they are
   marked in its quote); the earliest of equals. Without any, a keyword window opens at its start
   and a meaning window 1 s before it, as before. Marks are counted on `[[:space:]]+`.

## Consequences

- On share (deploy `share-20261120-2`) every demo query finds its film in the top 3 (15 first;
  `Roosevelt in Casablanca` second, after a Roosevelt record), and 15 of the 16 first moments are
  within ±15 s (7 of 16 before). `what starts forest fires` opens first at 1:28, a keyword window
  that says "forest" and "fire" together, and second at 0:34, the meaning window (0:27 expected).
  Of the 18 queries with no answer in the films, 3 return a film by its transcript ("stock market
  crash", "girl", "Theodore Roosevelt speech", each About Faces), against 17 before.
- The demo plan's Smoke Jumpers moments were approximate; `demo/video/queries.json` now has the
  times where CDL's transcript says the words.
- 0.50 is set on four films. Demo's backfill (54.8 hours) and the relevance kit should set it
  again; a larger corpus raises the chance that an unrelated window passes it.
- `momentAnchorMs` reads every marked word of a moment's window (`ts_headline`, `HighlightAll`),
  at most three windows a hit; the old code read the first.
