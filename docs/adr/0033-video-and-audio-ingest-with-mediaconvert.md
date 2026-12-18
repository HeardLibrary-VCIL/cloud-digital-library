# 0033. Video and audio ingest: MediaConvert Probe and a `.sync` job to HLS, posters from frame captures

- **Status:** Accepted
- **Date:** 2026-10-11
- **Deciders:** project lead (S16 plan board, round 1: D3 native player and hls.js, D5 sidecar
  captions now, Transcribe later); core team (`.sync` over a task-token callback, Probe over
  mediainfo, the Default queue, the job settings)
- **Slice:** S16b (S16c adds the AV canvases and the players)

## Context

S16a ([0032](0032-media-delivery-and-buckets.md)) added media kinds, `file_set_derivatives`, the
`media` bucket served at `/media/*` and the validator's access types for video and audio, with
video and audio kept out of `CDL_INGESTIBLE_WORK_TYPES` until they can be processed. Browsers
play adaptive streams (HLS: hls.js on MediaSource, Safari natively), not archive masters
(ProRes, DV, MPEG-2, WAV). Lambda cannot transcode them: 15 minutes on about 1.7 vCPU at the
sandbox's 3008 MB quota ([0026](0026-pyramid-step-within-3008-mb.md)) is roughly real time for
one 1080p rendition, and static ffmpeg builds with x264 are GPL-3. The VPC has no NAT or ECR
endpoints, so containers would need a new image pipeline. The account is shared: MediaConvert
allows 10 queues per region, and its `Default` queue (200 concurrent jobs) already exists.
Thumbnails, cards and the staff UI key on "a file set with its own image" (0032).

## Decision

- **Steps.** An access file of a video or audio work runs
  `mime → digest → exif (skipped) → master → probe → transcode → collect → (video) poster →
finalize` in its ProcessFileSet child; the `MediaKind` Choice (named `NeedsPyramid` until S16d) sends it there on `role = A`
  and `workType` video or audio. Preservation files are copied as masters only, as before.
- **Probe** (`ingest-probe`, 512 MB): MediaConvert `Probe` on the master's `s3://` URL (it reads
  with the caller's credentials, so the function has `s3:GetObject` on `masters/*`; checked on
  the demo account before the slice). The summary (`MediaFacts`: container, duration, video
  codec, coded and display size after rotation and with square pixels, frame rate, interlacing,
  audio codec, channels, sample rate, whether captions are embedded) is recorded as
  `file_sets.media`. Files MediaConvert cannot read fail `media-unreadable`; over 6 hours
  `media-too-long`; a video work without a video track `media-no-video`; an audio work without
  audio `media-no-audio`. Probe is newer than the SDK in the Lambda runtime, so this function
  bundles its own SDK (`bundleAwsSdk` on `CdlFunction`).
- **The job is built in code, run by Step Functions.** The probe step also returns the job's
  `Settings` (`packages/ingest/src/process/av/job-settings.ts`, pure and tested per input
  profile) and `UserMetadata` (`cdlStage`, `fileSetId`, `batchId`). The `Transcode` state is the
  `mediaconvert:createJob.sync` integration (`tasks.MediaConvertCreateJob`, `RUN_JOB`): it
  submits them with the stage's MediaConvert role and waits (Step Functions watches the job
  through the account's managed rule `StepFunctionsGetEventsForMediaConvertJobRule`), at most
  3 hours. It keeps only the job id and `OutputGroupDetails`. A failed job is not retried (only
  `TooManyRequestsException` is); its `ErrorCode` and `ErrorMessage` become the row's
  `transcode-failed` error.
- **One job, two outputs.** An HLS group (6-second TS segments, `index.m3u8` and one playlist
  per rendition) to `media/<pt>/hls/` in the media bucket: for video, H.264 High QVBR renditions
  at 1080p (≤ 6 Mbit/s) when the source has it, 720p (3.5) and 480p (1.5), on the display size's
  short edge, never upscaled (smaller sources get one rendition at their own size), adaptively
  deinterlaced when Probe reports interlacing, with AAC 128 kbit/s (mono stays mono); for audio,
  AAC 128 and 64 kbit/s renditions (one 64 kbit/s rendition for mono). For video, a file group of
  at most 10 JPEG frame captures spread over the running time (at least a second apart) to
  `work/<pt>/frames/` in the derivatives bucket (private). Jobs run on the `Default` queue.
- **The MediaConvert role** may be assumed by `mediaconvert.amazonaws.com` for this account
  only (`aws:SourceAccount`), reads `masters/*` and writes `media/*` and `work/*`; the state
  machine may pass it to MediaConvert only (`iam:PassedToService`).
- **Collect** (`ingest-media-collect`, 512 MB; recorded as the `transcode` step): writes the
  `hls` derivative (the main playlist's key, top rendition size, the job's duration, the
  renditions and job id as attributes), copies the row's caption file from the batch's uploads
  to `media/<pt>/captions/<language>.vtt` (`text/vtt; charset=utf-8`) and writes its `captions`
  derivative, and lists the frame captures.
- **Poster** (the pyramid function, recorded as the `poster` step): the frame capture nearest a
  tenth of the running time whose mean brightness is at least 24 of 255 (five tried, then the
  nearest), pyramided at the file set's own key. A video then has `pyramid_key`, width and
  height like an image, so thumbnails, cards and the staff UI work unchanged. Audio has no
  image.
- **Finalize** records `media_kind`, `duration_ms` (from the job) and `media`.
- **Sidecar captions (D5).** The ingest sheet gains `captions` (a WebVTT file uploaded with the
  batch) and `captions_language` (a BCP 47 tag, `en` when empty) on access rows of video and
  audio works. The validator checks the file exists, is at most 10 MiB and starts with the
  WebVTT signature (`captions-invalid`), and refuses captions elsewhere
  (`captions-not-allowed`).
- **Admin API.** `FileSet` gains `mediaKind`, `durationMs`, `pageCount`, `media` and `delivery`
  (the same-origin paths of the finished stream, caption tracks and download copy); the
  Structure tab shows the running time.
- **Video and audio are ingestible** on every stage (`INGESTIBLE_WORK_TYPES` = image, video,
  audio): their processing is complete. Their canvases and players are S16c's; until then a
  video or audio work has a thumbnail (video) but no manifest.

## Alternatives considered

- **A task-token callback** (a start Lambda calling `CreateJob`, an EventBridge rule on
  `MediaConvert Job State Change` filtered by `userMetadata.cdlStage`, a callback Lambda calling
  `SendTaskSuccess`/`Failure`, the token stored per file set): what the plan first pictured and
  what Meadow does with SQS; two more functions, a rule, token storage and timeout handling for
  what `.sync` does with none.
- **mediainfo.js** (BSD-2-Clause WASM, ranged reads) instead of Probe: another dependency and
  bundle; Probe is free for the first million calls a month and reads S3 itself. It stays the
  fallback if Probe's S3 access changes.
- **Lambda or Fargate with ffmpeg**: time limits, GPL builds, and no container path (above).
- **A queue per stage**: the region allows 10 queues in a shared account; jobs are told apart
  by `UserMetadata.cdlStage` instead.
- **Passing embedded 608/708 captions through to WebVTT now**: Probe reports them
  (`media.embeddedCaptions`), but no fixture carries them to test the caption output against;
  sidecar files cover D5, and passthrough can join the job settings with Transcribe (S16f).
- **A separate poster function or curator-chosen offset** (Meadow's frame extractor): frame
  captures come from the same job; choosing an offset in the UI can come later.

## Consequences

- A stage's videos cost about $0.0375 per source minute to transcode at 1080p (MediaConvert
  Basic tier), audio $0.006; probes are free at this scale.
- The `Default` queue and the managed EventBridge rule are shared with the rest of the account;
  `UserMetadata.cdlStage` identifies this stage's jobs in the console.
- Deleting a work deletes its derivative rows; its streams, caption tracks and frame captures
  stay in S3, as images' pyramids do (0032). The integration tests delete theirs.
- S16c builds AV canvases from the `hls` and `captions` derivatives and the poster image, and
  the players on `delivery.hls`.
