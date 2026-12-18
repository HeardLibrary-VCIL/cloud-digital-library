# Demo content

Sample content for the long-lived `demo` stage, ingested through the product's own batch path
(presigned uploads, validation, approval, the IngestBatch workflow) by
[`scripts/seed-demo.ts`](../scripts/seed-demo.ts). The presenter's script is
[docs/demo/DEMO-GUIDE.md](../docs/demo/DEMO-GUIDE.md).

| Path                    | What                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `seed/sheet.csv`        | ingest sheet of the seeded works: 21 works, 35 files                                 |
| `seed/collections.json` | the four collections, their members in order, publishing and representative works    |
| `live/sheet.csv`        | the batch the presenter ingests live: 4 works, one row fails validation (its date)   |
| `live/sheet-fixed.csv`  | the same sheet with that row corrected                                               |
| `live/files/`           | the live batch's TIFFs, written by `npm run demo -- fetch` (gitignored)              |
| `ui-batch/`             | the seed batch with `UIBATCH-` accessions, for the batch screens (gitignored)        |
| `sources.json`          | every file: the catalog record it comes from, the download URL and the rights        |
| `media/`                | video and audio: `sheet.csv` (2 works), `collections.json`, `sources.json`, captions |
| `video/`                | transcript-search films: two batch sheets (5 works), sources, collection, queries    |

## Seeding a stage

```sh
aws sso login --sso-session <SSO_SESSION>   # or however you sign in to the profile in cdl.local.json
npm run demo -- users        # demo-admin, demo-editor, demo-viewer -> .demo-credentials (gitignored)
npm run demo -- fetch        # downloads ~1.3 GB once into .cache/demo-seed, writes 3000 px LZW TIFFs
npm run demo -- seed         # batch ingest of seed/sheet.csv, then collections and publishing
npm run demo -- media        # video and audio: downloads ~70 MB, ingests media/sheet.csv (MediaConvert)
npm run demo -- video-fetch  # transcript-search films: downloads ~2.6 GB, checks them, one ffmpeg copy
npm run demo -- video        # ingests video/batch-a and video/batch-b (--dry-run: local checks only)
```

`video` and its films, rights and demo queries: [video/README.md](video/README.md).

`media` (S16c) downloads the film and the recording into `.cache/demo-seed/media`, ingests them
with the caption file `media/trrs-1147.en.vtt` as one batch (`Idempotency-Key` `demo-media-v1`;
MediaConvert makes the HLS streams in a few minutes), publishes them and creates the collection
_Theodore Roosevelt's 1912 Campaign_ (`roosevelt-1912`). `reset` leaves them alone.

Each command is idempotent; `seed` skips the batch once it has completed (it is created with the
`Idempotency-Key` `demo-seed-v1`). After a demo, `npm run demo -- reset` deletes the four works
the live batch created (so it can be ingested again) and restores the seeded works' records,
visibility, publishing and page order and the collections' members and flags; the restores are new
versions, so each work's history still shows the demo's edits. Batches, exports and imports stay
listed. All commands take `--stage <stage>` (default `demo`).

The masters are downscaled to 3000 px on the long edge so uploads stay quick (5–15 MB each,
about 300 MB for the seed); the originals are 30–130 MB scanner TIFFs (photochroms, posters) and
JPEG 2000 page images (books, fetched as JPEG from the Library of Congress IIIF image service).

## A batch to upload by hand

`npm run demo -- ui-batch` (after `fetch`) writes `demo/ui-batch/`: `sheet.csv`, the seed sheet with
`UIBATCH-` before every accession number so it does not collide with the seeded works, and
`files/`, the seed's 35 masters. In the staff UI's batch screens, drop `sheet.csv` as the sheet and
the `files` folder as the files (the folder's own name is not part of the paths). Ingesting it
twice collides with itself; delete its works first.

## Sources and rights

Everything comes from the [Library of Congress](https://www.loc.gov/). The Library's rights
advisory for each item is quoted below; the photochroms (published 1898–1905), the WPA-era
posters (US federal and Federal Art Project works, 1936–1940) and the two books (published in the
US in 1900 and 1924) are in the public domain in the United States, so the records carry the
rights statement [NoC-US](http://rightsstatements.org/vocab/NoC-US/1.0/). Credit line: _Library of
Congress, Prints & Photographs Division_ (photochroms, posters), _Rare Book and Special
Collections Division_ (Oz), _General Collections_ (Little Jack Rabbit).

| Accession   | Title                                                    | Source                                             | Rights advisory                                     |
| ----------- | -------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------- |
| PHC-0001    | Boulder, Colorado                                        | [2008679706](https://www.loc.gov/item/2008679706/) | No known restrictions on publication.               |
| PHC-0002    | Pike's Peak from Gateway, Colorado                       | [2008676347](https://www.loc.gov/item/2008676347/) | No known restrictions on publication.               |
| PHC-0003    | Long's Peak from Mont Alto, Colorado                     | [2008678209](https://www.loc.gov/item/2008678209/) | No known restrictions on publication.               |
| PHC-0004    | Ouray, Colorado                                          | [2008678205](https://www.loc.gov/item/2008678205/) | No known restrictions on publication.               |
| PHC-0005    | Cripple Creek, Colorado                                  | [2008679704](https://www.loc.gov/item/2008679704/) | No known restrictions on publication.               |
| PHC-0006    | Seven Falls, Cheyenne Canyon, Colorado                   | [2008678056](https://www.loc.gov/item/2008678056/) | No known restrictions on publication.               |
| PHC-0007    | Marshall Pass, Colorado                                  | [2008679705](https://www.loc.gov/item/2008679705/) | No known restrictions on publication.               |
| PHC-0008    | Box Cañon, Ouray, Colorado                               | [2008676324](https://www.loc.gov/item/2008676324/) | No known restrictions on publication.               |
| PHC-0009    | Upsilon Peak, Estes' Park, Colorado                      | [2008676343](https://www.loc.gov/item/2008676343/) | No known restrictions on publication.               |
| PHC-0010    | Colorado. Gray's and Torrey's Peaks                      | [2008679696](https://www.loc.gov/item/2008679696/) | No known restrictions on publication.               |
| PHC-0011    | Colorado. Aspen silver mines                             | [2008678057](https://www.loc.gov/item/2008678057/) | No known restrictions on publication.               |
| PHC-0012    | Colorado. Burros at silver mine                          | [2008678064](https://www.loc.gov/item/2008678064/) | No known restrictions on publication.               |
| PHC-0013 \* | Cheyenne Mountain, Colorado                              | [2008676336](https://www.loc.gov/item/2008676336/) | No known restrictions on publication.               |
| PHC-0014 \* | Mount Sneffles Range, Colorado                           | [2008678052](https://www.loc.gov/item/2008678052/) | No known restrictions on publication.               |
| PHC-0015 \* | Trout Lake, Colorado                                     | [2008678053](https://www.loc.gov/item/2008678053/) | No known restrictions on publication.               |
| PHC-0016 \* | Pikes Peak Avenue, Colorado Springs                      | [2008679694](https://www.loc.gov/item/2008679694/) | No known restrictions on publication.               |
| WPA-0001    | Yellowstone National Park, Ranger Naturalist Service     | [2007676133](https://www.loc.gov/item/2007676133/) | No known restrictions on publication.               |
| WPA-0002    | Zion National Park, Ranger Naturalist Service            | [2007676134](https://www.loc.gov/item/2007676134/) | No known restrictions on publication.               |
| WPA-0003    | Grand Canyon National Park, a free government service    | [2007676131](https://www.loc.gov/item/2007676131/) | No known restrictions on publication.               |
| WPA-0004    | Lassen Volcanic National Park, Ranger Naturalist Service | [2007676132](https://www.loc.gov/item/2007676132/) | No known restrictions on publication.               |
| WPA-0005    | See America. Visit the national parks                    | [98518589](https://www.loc.gov/item/98518589/)     | No known restrictions on publication.               |
| WPA-0006    | Wild life: the national parks preserve all life          | [92522682](https://www.loc.gov/item/92522682/)     | No known restrictions on publication.               |
| WPA-0007    | Don't kill our wild life                                 | [92509203](https://www.loc.gov/item/92509203/)     | No known restrictions on publication.               |
| RBK-0001    | The wonderful Wizard of Oz (1900), 10 page images        | [03032405](https://www.loc.gov/item/03032405/)     | none given; published 1900, public domain in the US |
| RBK-0002    | Little Jack Rabbit's big blue book (1924), 6 page images | [24012451](https://www.loc.gov/item/24012451/)     | No known restrictions; no copyright renewal found.  |

\* the live batch (`live/`). Catalog values (titles, dates, names, subjects, call numbers) are
taken from the Library's records and lightly adapted to the CU MODS profile; WPA-0007 is seeded
private and unpublished on purpose (the guide publishes it live).

### Video and audio (`media/`)

| Accession | Title                                         | Source                                             | Rights                                                                                         |
| --------- | --------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| MED-0001  | TR speaking at [Pueblo] Colorado, 1912 (film) | [mp76000005](https://www.loc.gov/item/mp76000005/) | Copyright: no reg.; no known restrictions (Library of Congress Motion Picture rights advisory) |
| MED-0002  | The right of the people to rule (1912)        | [99391599](https://www.loc.gov/item/99391599/)     | A 1912 sound recording: public domain in the US since 2022 (Music Modernization Act)           |

Credit line: _Library of Congress, Motion Picture, Broadcasting, and Recorded Sound Division_
(Theodore Roosevelt Association Collection). The recording's captions cover its opening (about
50 seconds): timed from a machine transcription (Amazon Transcribe) and worded from the text of
the speech; the rest of the cylinder is too worn for a transcription to be trusted.

## CU sample collections (demo stage only)

Sample data from CU Boulder's current digital library (LUNA, `cudl.colorado.edu`): three LUNA CSV
exports, converted to the MODS profile by [`packages/importers`](../packages/importers/README.md)
and ingested through the batch API with `npm run demo -- batch`, one collection each. Neither the
exports nor the media are in the repository; they are not part of `seed` or `reset`, and the
`share` stage does not have them. Step-by-step directions for importing exports like these (and
for loading the rest later):
[Importing LUNA exports into a stage](../packages/importers/README.md#importing-luna-exports-into-a-stage).

What the demo stage holds now:

| Collection (DOI)                                                                                                      | Export schema | Loaded on demo                                                                     | Rights (source)             | Visibility |
| --------------------------------------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------- | --------------------------- | ---------- |
| [Dwight Garrigues Lavender Collection](https://doi.org/10.25810/94wb-hw34) (`lavender-collection`)                    | `vra`         | **233 works** (all 233 records: 230 photographs, 3 albums of 263 pages; 493 files) | NoC-US                      | public     |
| [Conference on World Affairs Audio Archive](https://doi.org/10.25810/63mq-9r87) (`conference-on-world-affairs-audio`) | `pbcore`      | **40 audio works** (of 380 recordings)                                             | InC (streamed openly by CU) | public     |
| [Soundscapes of the People](https://doi.org/10.25810/r8kf-7k02)                                                       | `mods`        | **none**: the videos were not loaded (no collection yet)                           | InC (streamed openly by CU) | —          |

The audio is a representative subset, chosen on purpose; the other 340 recordings and all 46
videos were deliberately not loaded. The 46 video originals come to 277.5 GB (0.18–18.3 GB each,
24 of them over the batch upload's 5 GiB per-file limit), the 380 recordings to about 30 GB and
500 hours, and transcoding everything would cost several times the demo stage's monthly budget.
The 40 recordings are spread evenly over the conference's dates (1957–2003), with speakers such
as R. Buckminster Fuller, Ralph Nader, Roger Ebert, Margot Adler and Molly Ivins and lengths from
42 minutes to 2 hours 6 minutes. Six interviews were chosen and downloaded for a later batch (2021–2024,
27 minutes to almost 2 hours, 7.3 GB; see the directions above). Images are LUNA's IIIF images at
full size (JPEG, up to 7289 px); seven of the MP3s start with 417 NUL bytes at the source and
are loaded without them.

The works were ingested before the importer repaired text garbled at the source (UTF-8 read as
Windows-1252, e.g. `â€œin and outâ€` for `“in and out”`, in some CWA descriptions and 11 Lavender
inscriptions): their records still show it until they are updated (see the directions).
