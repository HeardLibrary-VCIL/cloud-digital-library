# 0035. Video and audio canvases, and the players: the browser's own element with hls.js

- **Status:** Accepted
- **Date:** 2026-10-11
- **Deciders:** project lead (S16 plan board, round 1: D3 native player and hls.js, D5 sidecar
  captions); core team (the canvas shape, the light build, audio in a video element, the budget
  method)
- **Slice:** S16c

## Context

S16b ([0033](0033-video-and-audio-ingest-with-mediaconvert.md)) turns video and audio access
files into HLS streams in the media bucket (`/media/*`,
[0032](0032-media-delivery-and-buckets.md)) with `hls` and `captions` derivatives, and a video's
poster as the file set's own image. Until now a manifest only had image canvases
([0022](0022-iiif-presentation-3.md)), so a video work had a thumbnail but no manifest, and
neither viewer could play anything. Safari, iOS and recent Chrome play HLS natively; Firefox
(and older Chrome and Edge) only through Media Source Extensions and a JavaScript demuxer. Both sites run under strict
CSPs (`script-src 'self'`, hashed styles), the public site on another origin than the media.
The staff UI's bundle budget counted every chunk, so any player library broke it.

## Decision

- **AV canvases** (Presentation 3): a finished video or audio access file (`hls` derivative
  `complete`, a running time) is a canvas in rank order with the images and PDF pages
  (`canvasSources`). A video canvas has the top rendition's `width` and `height` and a
  `duration` in seconds, a `painting` annotation whose body is the main playlist
  (`type: Video`, `format: application/vnd.apple.mpegurl`, absolute on the request's host), the
  poster as `thumbnail` and as `placeholderCanvas`, and one `supplementing` annotation page with
  a WebVTT `Text` body per caption track (`language`, label `Captions (English)`). An audio canvas
  has a `duration` only and a `Sound` body. Image manifests are unchanged.
- **Audio alone has no thumbnail.** `thumbnail` becomes optional on manifests, canvases and
  collection members, and a work of audio alone has a manifest without one; cards fall back to
  their placeholder.
- **The player is the browser's own `<video>`** (D3), with its accessible controls, keyboard and
  caption menu, and `<track kind="captions">` for each track (so no HLS subtitle renditions are
  needed). Where the element cannot play HLS itself (`canPlayType` is empty: Firefox, older
  Chrome and Edge), **hls.js's light build** (Apache-2.0, 114 KB gzipped) attaches it through MSE. It is
  loaded with `import()` only when a stream plays: its own chunk on both sites. It injects no
  styles and evaluates no code; its worker runs from a `blob:` URL, which
  `worker-src 'self' blob:` already allows, and MSE needs `media-src blob:` (0032). The public
  site sets `crossorigin="anonymous"` because streams and caption files are on the API's origin
  (CORS `*`).
- **Audio plays in a `<video>` element too**, over an icon, so its caption cues show; it is
  labelled `Audio: <title>`.
- **Public site:** the reader keeps its frame, page turns, strip and full screen; a video or audio
  canvas plays on the stage alone (`MediaStage`, lazily loaded) without the zoom tools, the strip
  shows the poster (or an audio icon) with the running time, a work with streams counts "items",
  and Download offers the caption files.
- **Staff UI:** the Viewer tab shows a `MediaViewer` (same element and loading) for video and
  audio file sets with a finished stream, on the same-origin `delivery` paths; the dev server
  proxies `/media` with the API and IIIF.
- **The staff UI's budget counts the initial load:** the entry chunk and what it imports
  statically, still 470 KB gzipped, as the public site's budget does (0031). Chunks loaded on
  demand have a budget of their own, 130 KB (hls.js today).
- **Demo content:** `npm run demo -- media` ingests a 1912 film and a 1912 cylinder recording of
  Theodore Roosevelt from the Library of Congress (public domain) through the batch path,
  publishes them and gathers them in a collection; the recording's captions (its opening) are in
  the repository, timed from a machine transcription and worded from the speech's text.

## Alternatives considered

- **Video.js** (Apache-2.0): its own skin, apart from the design system, and an injected
  `<style>` unless `VIDEOJS_NO_DYNAMIC_STYLE` is set; larger.
- **media-chrome or Vidstack** (MIT): nicer controls, but web components whose shadow-DOM styles
  need checking against `style-src`; native controls are accessible already.
- **Clover IIIF** in place of the reader: CSS-in-JS needs `'unsafe-inline'` styles, and it would
  replace the reader the public site just shipped.
- **hls.js's full build** (189 KB): subtitles, alternate audio and DRM we do not use.
- **`<audio>` for audio**: semantically closer, but browsers show no caption cues for it.
- **Raising the staff budget to ~600 KB**: it would stop guarding the first screen, which is
  what the budget is for; lazy chunks are what a viewer downloads only when it needs them.

## Consequences

- Any IIIF viewer that plays Presentation 3 AV (Mirador 4 with its plugins, Clover, Theseus) can
  open a video or audio work's manifest; the official presentation validator passes it.
- Media is public at unguessable paths, like images (D2); signed delivery (S16g) will have to
  sign hls.js's requests (`xhrSetup`) and make the browsers with native HLS use hls.js too.
- A new lazy dependency of a viewer counts against the lazy budget, not the first screen.
- Chrome and WebKit play natively in the Playwright suite; one Chrome test hides native HLS so
  that hls.js, its `blob:` worker and MSE run under the site's real CSP.
