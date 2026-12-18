# Demo guide: Cloud Digital Library on the `demo` stage

A presenter's script for a 20–30 minute demo of slices S0–S9: the staff UI (sign in, search,
works, deep-zoom viewer, editing with history and conflict detection, collections, a live batch
ingest with a failing row, CSV and MODS export, CSV re-import) and the public and IIIF APIs. Every
step below was rehearsed on 2026-10-09; the stage was then redeployed under the Cloud Digital
Library names (`Cdl-demo-*`, tag `demo-20261009-2`) and re-seeded, and its key steps re-checked.

## The stage

| What                      | URL                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| Staff UI                  | `https://<STAFF_UI_DOMAIN>/`                                                                      |
| Public site               | `https://<PUBLIC_SITE_DOMAIN>/`                                                                   |
| Public API                | `https://<STAFF_UI_DOMAIN>/api/v1`                                                                |
| IIIF Presentation 3       | `https://<STAFF_UI_DOMAIN>/api/v1/iiif`                                                           |
| IIIF Image API 3          | `https://<STAFF_UI_DOMAIN>/iiif/3`                                                                |
| Admin API (Cognito JWT)   | `https://<STAFF_UI_DOMAIN>/api/admin/v1`                                                          |
| Sign-in (Cognito managed) | `https://cdl-demo-<ACCOUNT_ID>.auth.us-east-1.amazoncognito.com` (Edge output `CognitoDomainUrl`) |

`<STAFF_UI_DOMAIN>` is the demo's Edge distribution and `<PUBLIC_SITE_DOMAIN>` its public site's;
neither is written down here or in `cdl.local.json`. Print them, read from the stack outputs of
`Cdl-demo-Edge` and `Cdl-demo-PublicSite`:

```sh
npm run urls -- --stage demo     # the table above, with the real hosts
```

Staff accounts (passwords in `.demo-credentials` at the repo root, gitignored; `jq . .demo-credentials`):

| User          | Group    | Can                                         |
| ------------- | -------- | ------------------------------------------- |
| `demo-admin`  | `admin`  | everything, including deletes               |
| `demo-editor` | `editor` | create and edit works, collections, batches |
| `demo-viewer` | `viewer` | read only                                   |

No `.demo-credentials`? With AWS access (`aws sso login --sso-session <SSO_SESSION>`), run
`npm run demo -- users`: it creates missing users and writes the file (existing passwords are kept;
`--reset` sets new ones).

Seeded content (Library of Congress, public domain; sources in [demo/README.md](../../demo/README.md)):

| Collection                                   | Works                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| Colorado in Photochrom, 1898-1905 (featured) | 12 color photochroms: Boulder, Pikes Peak, Longs Peak, Ouray, Cripple Creek…        |
| National Park Posters of the WPA Era         | 7 silkscreen posters; _Don't kill our wild life_ (WPA-0007) is private, unpublished |
| Children's Books, 1900-1924                  | _The Wonderful Wizard of Oz_ (10 pages, paged), _Little Jack Rabbit_ (6 pages)      |
| Peaks of the West (draft, unpublished)       | 4 works that also belong to other collections                                       |

Handy ids for the API section:

```sh
export CDL=$(npm run -s urls -- --stage demo --json | jq -r '.staffUi | rtrimstr("/")')  # https://<STAFF_UI_DOMAIN>
export API=$CDL/api/v1 ADMIN=$CDL/api/admin/v1
export OZ=01a12249-05fb-75d9-8b99-56073a963587          # The wonderful Wizard of Oz (RBK-0001)
export BOULDER=01a12249-05f5-7cc7-b251-57498c1ac822     # Boulder, Colorado (PHC-0001)
export MARSHALL=01a12249-05f9-7034-816b-85991756bcc4    # Marshall Pass, Colorado (PHC-0007)
export COVER=01a12249-063b-7da7-abca-7e2a556eed35       # Oz front cover (an image / file set id)
export PHOTOCHROMS=01a12249-8935-7b7b-a3ca-797cf6ed4eeb # Colorado in Photochrom collection
```

## Share stage

`share` (`Cdl-share-*`) is a second long-lived stage for testers to try on their own: the same
seeded content, but its own URLs, database, buckets and staff accounts, so nothing they do changes
`demo`. It follows demo's rules (retained data, termination protection, no
ADMIN_USER_PASSWORD_AUTH) and deploys from a clean HEAD tagged `share-YYYYMMDD` (or
`share-YYYYMMDD-N`). Its URLs are not written down either:

```sh
npm run urls -- --stage share    # staff UI, public site, Public, IIIF and Admin API, sign-in
```

Staff accounts `share-admin`, `share-editor` and `share-viewer`, passwords under `"share"` in
`.demo-credentials` (gitignored): `jq .share .demo-credentials`. Hand testers the editor or viewer
login; `npm run demo -- users --stage share --reset` sets new passwords when the testing ends.

Every `npm run demo` command takes `--stage share`:

```sh
git tag share-YYYYMMDD && npm run deploy -- --stage share   # first deploy: no public site yet
npm run demo -- users --stage share     # share-admin, share-editor, share-viewer
npm run demo -- seed --stage share      # the seed batch, collections, publishing
npm run demo -- media --stage share     # the film and the recording
npm run demo -- reset --stage share     # back to the seeded state after testers
npm run demo -- wake --stage share
```

Its public site's `site.json` is `packages/public-ui/examples/share.site.json`: demo's page with
share's work and image ids (hero PHC-0003, about and not-found pages RBK-0001 pages 7 and 10), and
`infra/public-site.json` names share's link-preview image (PHC-0003). A fresh seed makes new ids:
update both, commit, tag and deploy again (the public site comes with the second deploy, once the
Edge stack exists). Tests that suit a long-lived stage:

```sh
# Signs in as the share staff; admin-ui.test.ts creates users (refused here) and
# search-benchmark.test.ts writes 10,000 works, so both are left out
npm run test:integration -- --stage share -- $(cd tests/integration && ls *.test.ts | grep -v -e admin-ui -e search-benchmark)
PUBLIC_SITE_STAGE=share PUBLIC_SITE_URL=https://<PUBLIC_SITE_DOMAIN> npm run test:public-site
```

## Pre-demo checklist

**The day before**

- [ ] `aws sso login --sso-session <SSO_SESSION>`, then in the repo `npm ci` and `npm run demo -- fetch`
      (once per machine: downloads the images, writes the live batch to `demo/live/files/`).
- [ ] `npm run demo -- reset`: puts the stage back to its seeded state (deletes the live batch's
      works, restores edited records, page order, collections).
- [ ] Sign in once as `demo-admin` to check the password; decide which browser you present from.

**30 minutes before**

- [ ] Wake Aurora (it pauses after an idle hour; the first request after that takes 15–30 s, more
      after a day): `npm run demo -- wake` (polls until search answers), or without AWS access:
      `curl -s -o /dev/null -w '%{http_code}\n' "$API/search?q=wake$RANDOM"` until it prints `200`
      (a `503` with `Retry-After` means "still resuming").
- [ ] Open in tabs: the staff UI (signed in as `demo-admin`), the public site, the Mirador and
      Universal Viewer links of step 10, and a terminal with the `export` lines above.
- [ ] In a Finder window, have `demo/live/` open (`sheet.csv`, `sheet-fixed.csv`, `files/`).
- [ ] Optional, for the permissions aside: a private window signed in as `demo-viewer`.

**5 minutes before**

- [ ] Wake Aurora again if the last request was over 45 minutes ago (auto-pause is 1 hour on demo).

## UI walkthrough (≈ 20 minutes)

### 1. Sign in (1 min)

Open `https://<STAFF_UI_DOMAIN>/`. The UI redirects to Cognito managed login
(authorization code + PKCE; no passwords pass through our code). Sign in as `demo-admin`.
You land on **Works**; the user menu (top right) shows the username.

_Say:_ staff accounts live in a Cognito pool with `admin` / `editor` / `viewer` groups; an
institution federates its own identity provider (e.g. Entra ID) into the same pool, so its staff
sign in with their institutional accounts.

### 2. Browse and search works (2 min)

- The **Works** list shows the 21 seeded works with accession number, type, visibility and
  last update.
- Type `silver` in **Search works**: two photochroms of silver mines. Clear it and type `PHC-001`:
  the search also matches the start of accession numbers (PHC-0010 to PHC-0012).
- Try web-search syntax: `"pikes peak" or "longs peak"`, `national park -yellowstone`.
- Open **Collections** in the side navigation: four collections; _Peaks of the West_ is
  "Not published".

### 3. Open a work and its image viewer (3 min)

- From **Works**, open **The wonderful Wizard of Oz** (RBK-0001).
- **About**: the form is generated from the MODS profile (titles, names with MARC relator
  roles, genres, origin, physical description, subjects, identifiers, location, rights). The
  work is Public, Published, viewing behavior Paged.
- **Viewer**: deep zoom on the IIIF image service (tiles are cut on the fly from a pyramidal TIFF
  the ingest built). Use the zoom buttons or scroll; pick other pages in **Image**.
- **Structure**: the 10 page images (access files) with thumbnails in reading order. Move
  "Plate: the house in the cyclone" up one and **Save order**: "Saved the new order." Reordering
  is a work edit (a new version). Move it back down and save again (or leave it for `reset`).

### 4. Edit metadata, history, and the stale-edit conflict (4 min)

- Open **Marshall Pass, Colorado** (PHC-0007) and, before editing, open the same work in a
  **second browser tab** (copy the URL).
- In the first tab: **About** → **Abstracts** → **Add abstracts**, type e.g. _"A Denver & Rio
  Grande narrow-gauge train crossing the Continental Divide at Marshall Pass."_ → **Save** (bottom
  right): "Saved version N." (the version number in the header goes up by one).
- **History**: one row per version with who saved it and when; expand the newest **Version N as saved**
  to see the record.
- Switch to the second tab (still at the old version), change the title, **Save**: the red alert
  **"This work changed – Someone else changed this since you opened it…"** appears instead of
  overwriting. **Reload** shows the current version.

_Say:_ every write carries the version it was based on (`If-Match`); the API refuses stale writes
with 412, so two catalogers can never silently overwrite each other. Each save is one database
transaction that also records the revision, rebuilds the search document and queues an event.

- The public API shows the edit at once (cached up to 60 s); the IIIF manifest may lag up to
  5 minutes (see Known limits).

### 5. Organize a collection and publish (3 min)

- Open **Upsilon Peak, Estes' Park, Colorado** (PHC-0009) → **Collections** tab: it is in
  _Colorado in Photochrom_ at position 9. **Add to collection** → choose **Peaks of the West** →
  **Add**: "Added to Peaks of the West." A work can be in any number of collections.
- **Collections** → **Peaks of the West**: title, slug, description, visibility, **Published**,
  **Featured**, and the member list. Tick **Published** → **Save**: "Saved the collection."
  Within a minute it appears in `curl -s $API/collections | jq '.items[].slug'`.
- Publishing a work: open **Don't kill our wild life** (WPA-0007), private and unpublished. Set
  **Visibility** to Public, tick **Published**, **Save**: it now shows in public search
  (`curl -s "$API/search?q=kill+wild" | jq .total` → 1). Only published, public works and
  collections are ever visible publicly.

### 6. Live batch ingest with a failing row (6 min)

The batch is in `demo/live/`: `sheet.csv` (one row per file; four works) and `files/` (four
TIFFs). Row 5 has the date `c1898`, copied from the catalog record, which is not a valid EDTF date.

1. **Batches** → **Create batch** → Label `Live demo: more Colorado photochroms` → **Create**.
2. **Choose sheet** → `demo/live/sheet.csv`. **Choose folder** → `demo/live/files` (Chrome asks
   to confirm uploading 4 files). The filename column names paths below the chosen folder.
3. **Upload**: "Uploaded the sheet and 4 files. Validate the batch next." The browser PUTs the
   files straight to S3 with presigned URLs (15 minutes, type and size pinned): nothing large
   passes through an API.
4. **Validate**: after a few seconds the batch is **Invalid**: 4 rows, 3 valid, 1 with errors.
   **Rows with errors** shows row 5 (PHC-0016, `pikes-peak-avenue-colorado-springs.tif`):
   _"originInfo.dateCreated: must be an EDTF level 0 or 1 date (e.g. 1923, 1923-04, 192X,
   1920/1929) metadata-invalid"_. **Approve and ingest** stays disabled: no works are created
   from an invalid sheet.
5. Fix it: **Choose sheet** → `demo/live/sheet-fixed.csv` (the date is `1898`) → **Upload**
   ("the sheet and 0 files") → **Validate again** → **Valid**, 4 of 4 rows.
6. **Approve and ingest** → **Approve**. The batch goes Approved → Processing → **Completed**
   in about a minute: the **Processing** panel counts files ("All 4 files were ingested."), and
   each row links its new work.
7. Open **PHC-0013** (Cheyenne Mountain) → **Viewer**: the image is already deep-zoomable.
   New works arrive unpublished: tick **Published** and **Save** to show one publicly.

_Say:_ approval starts a Step Functions workflow: it creates the works and file sets, then a
Distributed Map runs mime → digest → exif → master copy → pyramid → finalize per file, each step
retried and idempotent. A corrupt file ends the batch "completed with errors" with that row's
error, without blocking the others.

### 7. Export CSV and MODS, edit, re-import (4 min)

- **Exports**: **Keywords** `national park` → **CSV sheet** → **Export**; then **MODS XML
  (zip)** → **Export**. Both are **Ready** within seconds (7 works); click the file names to
  download. (From the Works list, **Export results** exports the current search.)
- Show the zip: one MODS 3.8 document per work, named by accession number (`WPA-0001.xml`).
- Open the CSV in Numbers, Google Sheets or a text editor (Excel: save as _CSV UTF-8_): one row per
  work with `id`, `version`, `accession_number` and every MODS column; repeats are separated by
  `|`. Fill the `note.value` column of every row with e.g. _Featured in the Cloud Digital Library
  demo._ and save.
- **Imports** → **Choose sheet** → the edited CSV → **Import**: "Import completed – 7 works were
  updated, each with a new version in its history"; each row shows its version going up (e.g.
  `2 → 3`).
- Optional: import the **same file again**: "Nothing was changed – 7 rows have errors", each
  _"version: the work was changed (it is at version N) after this sheet was exported…"_. An
  import is all or nothing and never overwrites newer edits.

### 8. Permissions aside (1 min, optional)

In the private window signed in as `demo-viewer`, open any work: "You can view this work; editing
needs the editor role." and every field is read-only. The API enforces the same rule (step 10).

## Public site (≈ 4 minutes, optional)

The visitors' side: `https://<PUBLIC_SITE_DOMAIN>/` (stack `Cdl-demo-PublicSite`, tag
`demo-20261010-3`, [ADR 0031](../adr/0031-standalone-public-site.md)). A single-page app in the
staff UI's design, with no sign-in; it calls the same Public API and IIIF host as everything
below, from its own origin (CORS), and nothing else in the stage depends on it.

- **Home:** the hero photochrom, a search box with suggestions, the featured collections, and
  browse by decade and subject (facets of an empty search). Toggle dark mode in the header.
- **Search:** type `colorado`, tick _Colorado in Photochrom_ and _1890s_ (8 results); remove a
  chip; switch to the list and sort by date. The whole state is in the URL: copy it into a new
  tab.
- **A work:** open _The wonderful Wizard of Oz_: page and spread modes, the page strip and
  contents, `PageDown`/`PageUp` on the stage, `?page=` in the URL. Then Download (IIIF sizes),
  Cite (APA, MLA, Chicago, BibTeX, RIS), Share and IIIF (open in Mirador). Names and subjects in
  the record link to filtered searches.
- **Collections:** _National Park Posters of the WPA Era_ (its slug URL) is the search screen
  scoped to the collection. A made-up URL shows "We're not in Kansas anymore".
- **Video and audio:** _Theodore Roosevelt's 1912 Campaign_ (`/collections/roosevelt-1912`): the
  film _TR speaking at [Pueblo] Colorado, 1912_ plays from its poster in the browser's own player
  (HLS from `/media/*`, natively in Safari and Chrome, through hls.js in Firefox); the Edison cylinder _The right of the people to rule_ plays with captions for its
  opening (CC in the player), and Download offers the WebVTT file.
- **Phone:** the same URL on a phone: filters open in a sheet; the reader goes full width.

Talking points: it is one package with npm dependencies only (`verify` copies it out of the
repository and builds it there), one runtime `config.json` names the API, and a pasted link
shows the site-wide preview card.

## API walkthrough (≈ 6 minutes)

Everything public is anonymous, cached at the edge for 60 s (manifests 5 minutes) and open to any
origin (CORS). The `jq` filters only trim the output.

### 9. Public search, facets, works, collections

```sh
# Keywords + a facet filter, with facet counts for subject, name, genre, language, collection, year
curl -s "$API/search?q=colorado&f.genre=Panoramic%20views" \
  | jq '{total, titles: [.items[].title], genre: .facets.genre, year: .facets.year}'
# -> total 4: Boulder, Marshall Pass, Cripple Creek, Gray's and Torrey's Peaks

# Filters combine (AND); f.year takes a year or a range
curl -s "$API/search?f.subject=Mountains&f.year=1900-1909" | jq '{total, titles: [.items[].title]}'

# All works, by title, with every facet
curl -s "$API/search?sort=title&limit=5" | jq '{total, facets: (.facets | map_values(length))}'

# A work: the public record with its MODS and collections
curl -s "$API/works/$OZ" | jq '{title, behavior, yearStart, collections: [.collections[].title], names: [.mods.name[].namePart]}'

# Collections
curl -s "$API/collections" | jq '.items[] | {slug, title, workCount}'
```

### 10. IIIF: manifests in external viewers, image info and tiles

```sh
# Presentation 3 manifest: one canvas per page, painted by the image service; MODS as metadata
curl -s "$API/iiif/manifests/$OZ" | jq '{type, label, behavior, canvases: (.items | length), rights}'
# IIIF collection of the photochroms (12 manifests)
curl -s "$API/iiif/collections/$PHOTOCHROMS" | jq '{type, label, items: (.items | length)}'
```

Open a manifest in viewers that are not ours (they fetch it cross-origin):

- Mirador: `https://projectmirador.org/embed/?iiif-content=https://<STAFF_UI_DOMAIN>/api/v1/iiif/manifests/01a12249-05fb-75d9-8b99-56073a963587`
  (the Oz book: page through 10 canvases)
- Universal Viewer: `https://uv-v4.netlify.app/#?manifest=https://<STAFF_UI_DOMAIN>/api/v1/iiif/manifests/01a12249-05f5-7cc7-b251-57498c1ac822`
  (the Boulder panorama, with its rights statement)

```sh
# Image API 3: what the server can do for one image
curl -s "$CDL/iiif/3/$COVER/info.json" | jq '{width, height, tiles, profile}'
```

Image requests (open in the browser; `{region}/{size}/{rotation}/{quality}.{format}`):

- Whole image, fit in 800 px: `https://<STAFF_UI_DOMAIN>/iiif/3/01a12249-063b-7da7-abca-7e2a556eed35/full/!800,800/0/default.jpg`
- One region, 512 px wide (a tile of the lion): `https://<STAFF_UI_DOMAIN>/iiif/3/01a12249-063b-7da7-abca-7e2a556eed35/1024,1024,1024,1024/512,/0/default.jpg`
- Rotated, gray: `https://<STAFF_UI_DOMAIN>/iiif/3/01a12249-063b-7da7-abca-7e2a556eed35/full/!600,600/90/gray.jpg`

### 11. The authenticated Admin API

```sh
# No token: 401 from the API Gateway JWT authorizer
curl -si "$ADMIN/me" | head -1                                   # HTTP/2 401

# A token for demo-editor (Cognito SRP sign-in with the password in .demo-credentials; run from
# the repo root after `aws sso login`). The UI sends the same kind of token.
TOKEN=$(npx tsx scripts/seed-demo.ts token --user demo-editor)
curl -s -H "authorization: Bearer $TOKEN" "$ADMIN/me" | jq .  # username, groups, role

curl -s -H "authorization: Bearer $TOKEN" "$ADMIN/works?q=marshall" | jq '.items[] | {id, accessionNumber, title}'
curl -si -H "authorization: Bearer $TOKEN" "$ADMIN/works/$MARSHALL" | grep -i '^etag'  # the version

# Writes need If-Match: 428 without it, 412 when stale (RFC 9457 problem details)
curl -s -X PATCH -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"published":true}' "$ADMIN/works/$MARSHALL" | jq '{status, title}'          # 428
curl -s -X PATCH -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'if-match: "1"' -d '{"published":true}' "$ADMIN/works/$MARSHALL" | jq '{status, title, detail}'  # 412

# A viewer may read but not write: 403
VIEWER=$(npx tsx scripts/seed-demo.ts token --user demo-viewer)
curl -s -X PATCH -H "authorization: Bearer $VIEWER" -H 'content-type: application/json' \
  -H 'if-match: "1"' -d '{"published":true}' "$ADMIN/works/$MARSHALL" | jq '{status, detail}'  # 403
```

The full contracts are `openapi/admin.json` and `openapi/public.json` (OpenAPI 3.1, emitted from
the code). OAI-PMH is not built yet (S10).

## What's under the hood (talking points)

- **All serverless, one CDK app.** CloudFront in front of everything: the React staff UI from S3,
  the Admin and Public HTTP APIs (Hono on Lambda), the IIIF image Lambda (sharp, behind origin
  access control). Aurora PostgreSQL Serverless v2 reached only through the RDS Data API, so no
  Lambda sits in a VPC and there is no NAT. Step Functions runs ingest; Cognito signs staff in.
  Six stacks per stage (`Cdl-demo-*`), plus the public site's own on demo; the stateful one
  (Aurora, S3, Cognito) is retained and termination-protected on demo.
- **Idle cost near zero.** Aurora scales to 0 ACU and pauses after an idle hour on demo; nothing
  else has a floor (no NAT, no OpenSearch, no containers). The plan estimates about $2–3 per stage
  per month idle and $15–35 in active development; the measured cost report by tag is S13.
- **Standards first.** MODS 3.8 in and out (profile-driven forms, CSV ⇄ MODS round trips), EDTF
  dates, rightsstatements.org and Creative Commons rights, IIIF Image 3 and Presentation 3 (any
  IIIF viewer works, as Mirador and UV just showed), OAI-PMH next (S10).
- **Search in PostgreSQL.** Full-text search with weights, facets and cursors on a search
  document rebuilt in the same transaction as each edit, behind a `SearchPort` interface.
- **AI-ready seam.** The `vector` extension (pgvector) is already enabled in Aurora, and search
  goes through `SearchPort`: the stretch slice S14 adds text chunks, Bedrock Titan embeddings and
  hybrid (keyword + semantic) ranking without changing the API. Every edit already emits an
  outbox event, which is where an embedding worker hooks in.
- **Safe editing.** Optimistic concurrency everywhere (`If-Match`), a revision per save, batch
  ingest that validates everything before creating anything, imports that are all-or-nothing.

## Known limits (say them before someone finds them)

- **Pyramids are capped at 400 megapixels** (about 20,000 × 20,000). Larger masters are refused
  with `image-too-large`; the sandbox caps Lambda memory at 3008 MB. Way out: a smaller access
  copy, a quota increase, or a Fargate fallback.
- **Manifests can be stale for up to 5 minutes** after an edit (CloudFront cache), and renaming,
  publishing or deleting a collection does not yet update its member works' search entries (the
  collection facet) or manifests. Both are fixed by S11's outbox relay, cascade worker and
  CloudFront invalidation. (The seed and `reset` work around it by re-adding members.)
- **Aurora resumes in 15–30 s after an idle hour** (longer after a day). The APIs answer `503`
  with `Retry-After: 15` meanwhile; the UI retries. Wake it before presenting (checklist).
- **Not built yet:** S10 OAI-PMH, S11 outbox relay and cascades, S12 dashboards, alarms and
  runbooks, S13 hardening (read-only DB role, scoped deploy role, threat model, load tests, cost
  report, hand-off with Entra ID federation). The public site is a single-page app: every shared link gets the same preview card,
  there is no sitemap, and facets combine with AND only. A PDF page's text (its text layer,
  else Textract OCR; S16e) shows under the staff viewer only: the public site has no page-text
  search yet (S14c). No machine captions (S16f), and media is public at unguessable paths like
  images (S16g signs both).
- The demo runs in a shared AWS sandbox account; an institution deploys production to its own
  account (`cdl.local.json`, [docs/deploying.md](../deploying.md#deploy-to-your-own-aws-account)).

## After the demo

```sh
aws sso login --sso-session <SSO_SESSION>
npm run demo -- reset
```

deletes the four works the live batch created and restores every seeded work's record,
visibility, publishing and page order and the collections (members, published flags). The restores
are new versions, so histories keep the demo's edits; batches, exports and imports stay listed.
Re-seeding from scratch is `npm run demo -- seed` (idempotent; see [demo/README.md](../../demo/README.md)).

## Troubleshooting

| Symptom                                             | Fix                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A page or `curl` answers 503                        | Aurora is resuming: wait 15–30 s and retry (`npm run demo -- wake`).                       |
| Live batch: "work-exists" / "file-accession-exists" | The live batch was already ingested: run `npm run demo -- reset`, then create a new batch. |
| `npm run demo -- …` says the SSO session expired    | `aws sso login --sso-session <SSO_SESSION>`.                                               |
| `demo/live/files/` is missing                       | `npm run demo -- fetch` (downloads once into `.cache/demo-seed`).                          |
| Sign-in loops back to Cognito                       | Use the exact UI URL above (the only allowed callback); clear the site's session storage.  |
| A public change does not show                       | Public responses are cached 60 s, manifests 5 minutes.                                     |
