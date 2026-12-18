# 0049. Search matches what is said in video and audio, and opens the player there

- **Status:** Accepted; the floor and where moments open amended by
  [ADR 0050](0050-transcript-floor-and-moment-anchors.md), the transcript tsquery by
  [ADR 0051](0051-query-model-and-analyzer.md), the fusion of meaning matches by
  [ADR 0052](0052-keyword-first-fusion-policy.md)
- **Date:** 2026-11-20
- **Deciders:** project lead ("okay looks good lets start building", on the video transcription demo
  plan; "lets do the 1024 then for text to save space"; "we can label them as machine"); core team
  (the lists, the fallback, the moment times)
- **Slice:** S3 "Search and player" of the video transcription demo plan (§2.4, §4, §7.1)

## Context

Migration 0020 (S1) stores transcript windows in `content_chunks` (text, `start_ms`/`end_ms`,
each word's time, a GIN-indexed `search` tsvector) and their 1,024-d Nova MME text vectors in
`content_embeddings` (kind `transcript`, `chunk_id`), searched by
`nearest_public_transcript_matches_1024`. Search did not read either. Transcripts are kept out
of `work_documents.search`: a 2-hour transcript would swamp a record's ~100 words, and "matched
in the record" must stay apart from "matched in what was said".

## Decision

1. **Two more ranked lists in the one search statement**, beside the record keywords (`lex`) and
   the images (`vis`, ADR 0041), fused by the same reciprocal rank, 1/(60 + rank):
   - `tlex`: windows matching the query's tsquery through `content_chunks_search_idx`, joined to
     `work_documents` for visibility and the filters, the best 400 by `ts_rank`;
   - `tvec`: `nearest_public_transcript_matches_1024` (400 windows) above a similarity floor,
     0.35 to start (`TRANSCRIPT_MATCH_FLOORS`), to be calibrated on demo's video set (S4).

   Each ranks works by their best window. A record's excluded words (`-word`) leave out its
   transcript matches, as for images, and a window with them is no meaning match.

2. **A second query vector**, Nova MME `TEXT_RETRIEVAL` at 1,024-d (the windows' size; Nova's
   sizes are separate outputs and the image vector is `IMAGE_RETRIEVAL`), requested in parallel
   with the image vector inside the same cache, rate limit and breaker. A search takes a token
   per vector it does not have yet, all or none. Same model, so the Public API's IAM grant is
   unchanged.
3. **One fusion or none.** When either vector is unavailable the search is keyword only — of
   records **and** transcripts (`lex` + `tlex`) — with `contentSearch: unavailable`, rather than
   half a fusion. Cursors of the fused search carry a new scope (`image+transcript`), so a cursor
   from the image-only fusion is refused rather than continued in another ranking.
4. **Keyword search is unchanged until something said matches.** Without vectors, a query that
   matches no transcript window returns the record's `ts_rank` and `match: null`, as before;
   once a window matches, the record and transcript keyword lists are fused and `match` is set.
   Works without transcripts keep their image and keyword results.
5. **Moments.** `match` gains `transcript` (the better of the work's two transcript ranks),
   `moments` (at most 3, best first by their ranks in the two lists: file set, canvas `page`,
   `startMs`, `endMs`, a 35-word quote with the matched words, `via` keyword and/or meaning) and
   `momentCount`. A keyword moment opens at the first word of the query said in the window (from
   the words' times; a phrase so opens at the first of its words in the window, at worst a
   little early); a meaning moment 1 s before its window starts.
6. **The site** labels these "Matched in transcript (machine)", shows the quote, and links each
   moment as `/works/{id}?t=<seconds>[&page=n]`; the work page's player seeks there.

## Consequences

- With a query, the record keyword list now numbers its matches (`row_number`) in keyword-only
  search too; on the 10k-work PGlite benchmark p50/p95 stayed at 19-22/59-63 ms (23/69 before).
- Every new query costs two Bedrock calls instead of one (~$0.0000014 and ~0.30 s p50 more, in
  parallel), and the token bucket admits half as many new queries a second.
- The transcript floor is a first setting; S4 sets it from demo's queries.
