# Demo video: transcript search

Five public-domain films for the demo of searching the speech in video. Four narrated films on
distinct topics (35:33 in all) make **batch A**, ingested with transcription on; the silent film
makes **batch B**, ingested with it off. One of the five, _Smoke Jumpers_, is CU Boulder's own,
from its LUNA library. All five are gathered in the collection _Moving Images: Demo_
(`moving-images-demo`).

| Path                | What                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| `batch-a/sheet.csv` | VID-0001 to VID-0004, public video works (MODS rows, NoC-US)                                                    |
| `batch-b/sheet.csv` | VID-0005, the silent film                                                                                       |
| `sources.json`      | each film: its record, direct download, rights and the quoted evidence, and the expected size, MD5 and duration |
| `collections.json`  | _Moving Images: Demo_, its five works in order                                                                  |
| `queries.json`      | the demo queries and where in each film the answer is                                                           |
| `batch-*/files/`    | the films, placed by `video-fetch` (gitignored; hard links into the cache)                                      |

```sh
npm run demo -- video-fetch      # downloads ~2.6 GB into .cache/demo-seed/video, checks each file,
                                 # makes Smoke Jumpers' access copy with ffmpeg (a few minutes)
npm run demo -- video --dry-run  # checks the sheets, sources, collection and queries, and the
                                 # fetched files; no AWS
npm run demo -- video            # ingests batch A then batch B, publishes them, the collection
```

`video-fetch` checks every download against `sources.json`: its exact size, the MD5 the Internet
Archive publishes, a duration within a second, an H.264 picture and a sound track. A file that
fails is reported and left for you to delete. It needs `ffmpeg` and `ffprobe` on the path.

`video` ingests each batch with its own `Idempotency-Key` (`demo-video-a-v1`, `demo-video-b-v1`),
like `media`, and approves batch A with `processing.transcribe` on and batch B with it off.
The demo script uploads _Space Triumph!_ live in
the staff UI; for that, ingest batch A without its VID-0003 row and upload that row with
`batch-a/files/space-triumph-1962.mp4` by hand.

## The films

| Accession | Title                                                                | Source                                                                          | Duration | File                                   |
| --------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------- | -------------------------------------- |
| VID-0001  | About Faces (1941), dental health; narrated by Lowell Thomas         | [Internet Archive](https://archive.org/details/AboutFac1941) (Prelinger)        | 10:22.8  | MP4 H.264 640×480, 64.8 MB             |
| VID-0002  | Autobiography of a Jeep (1943); the jeep narrates                    | [Internet Archive](https://archive.org/details/autobiography_of_a_jeep)         | 9:33.2   | MP4 H.264 640×480, 59.7 MB             |
| VID-0003  | Space Triumph! Glenn Flight Thrills World (Universal Newsreel, 1962) | [Internet Archive](https://archive.org/details/1962-02-22_Space_Triumph)        | 6:12.0   | MP4 H.264 320×240 (`_512kb`), 27.1 MB  |
| VID-0004  | Smoke Jumpers (1949), U.S. Forest Service                            | [CU Boulder LUNA](https://doi.org/10.60807/nv7t4t70c84n) `CUB~33~33~46~1234272` | 9:25.5   | 353.5 MB copy of the 2,178 MB original |
| VID-0005  | A Trip Down Market Street Before the Fire (1906), silent             | [Library of Congress](https://www.loc.gov/item/00694408/)                       | 9:39.5   | MP4 H.264 1440×1080, 226.5 MB          |

**Smoke Jumpers' access copy.** The LUNA original (1080p, about 30.6 Mb/s) is over Amazon
Transcribe's 2 GB input limit, so the demo ingests an H.264 copy made with
`ffmpeg -i original.mp4 -map 0:v:0 -map 0:a:0 -c:v libx264 -crf 21 -preset slow -c:a copy -movflags +faststart copy.mp4`
(1080p at about 5 Mb/s: 353.5 MB, the same duration). `sources.json` records the LUNA
original as the film's source; the record's identifiers and location are CU's.

**The silent film** carries an AAC track of digital silence, so a "no audio track" check does not
skip it: with transcription on it would be transcribed (about $0.06) and end as no speech. Batch B
is the per-batch switch turned off.

## Rights

Every film is public domain in the United States; each record carries the rights statement
[NoC-US](http://rightsstatements.org/vocab/NoC-US/1.0/). `sources.json` quotes the evidence:

- **VID-0001:** a U.S. Public Health Service film (17 U.S.C. 105). Internet Archive `licenseurl`
  `http://creativecommons.org/licenses/publicdomain/`; Library of Congress 2001642585 names
  "United States. Public Health Service"; National Archives NAID 13265, "Records of the Public
  Health Service".
- **VID-0002:** an Office of War Information film. Internet Archive `licenseurl` public domain;
  National Archives NAID 38792, "Records of the Office of War Information", Access "Unrestricted".
- **VID-0003:** Internet Archive `licenseurl` public domain; "Universal City Studios gifted
  Universal Newsreel to the American people, put the newsreels into the public domain, and gave
  film materials to the National Archives in 1976".
- **VID-0004:** LUNA's record: "The organization that has made the Item available believes that
  the Item is in the Public Domain under the laws of the United States…",
  `http://rightsstatements.org/vocab/NoC-US/1.0/`.
- **VID-0005:** the Library of Congress: the collection's contents "are in the public domain and
  are free to use and reuse"; published 1906.

The abstracts are written from the catalog records and leave out the demo queries' phrases, so
a query that finds a moment finds it in the transcript, not in the record.

## Demo queries and expected moments

From `queries.json`. Moments are the cue starts (mm:ss) of the Internet Archive's caption files
for the IA copies; Smoke Jumpers' are where CDL's machine transcript has the words (on share,
2026-11-20; CU's segment notes put two of them 50 s and 8 s earlier). CDL's own transcript should
land within a few seconds; the acceptance test allows ±15 s and wants each film in the top 3.

| Film                   | Query                                                                 | Kind         | Expected                                                                           |
| ---------------------- | --------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------- |
| VID-0001 About Faces   | `rejected for bad teeth`                                              | exact phrase | 01:52 "more men are rejected for bad teeth than for any other reason"              |
|                        | `Danny Smith`                                                         | name         | 02:53 "Name, Danny Smith, age 24"                                                  |
|                        | `at what age should a child first see a dentist`                      | paraphrase   | 03:06–03:32 (age two; "as soon as all the baby teeth are through the gums", 03:25) |
|                        | `brushing alone does not prevent cavities`                            | paraphrase   | 07:37 "Danny brushes his teeth every day … but that doesn't stop decay"            |
| VID-0002 Jeep          | `general purpose`                                                     | exact phrase | 03:16 "From the words general purpose, they took the G and the P"                  |
|                        | `2,200 pounds`                                                        | number       | 04:03                                                                              |
|                        | `how fast were jeeps built`                                           | paraphrase   | 06:49–06:54 "one every two minutes. Thirty jeeps an hour"                          |
|                        | `Roosevelt in Casablanca`                                             | name         | 08:42; also meets demo's two 1912 Roosevelt works by their records (ranking)       |
| VID-0003 Space Triumph | `Yuri Gagarin`                                                        | name         | 00:50 (IA's caption cue starts at 00:54)                                           |
|                        | `zero G and I feel fine`                                              | exact phrase | 02:27, Glenn's own voice                                                           |
|                        | `heat shield came loose on re-entry`                                  | paraphrase   | 03:51 "Ground instruments indicated his heat shield was loose"                     |
|                        | `17,500 miles an hour`                                                | number       | 03:11                                                                              |
| VID-0004 Smoke Jumpers | `parachute firefighters`                                              | paraphrase   | 01:33 "smokejumpers, parachute firefighters"                                       |
|                        | `what starts forest fires`                                            | paraphrase   | 00:27 "Stinging with random savagery, or man becomes careless"                     |
|                        | `single-point release harness`                                        | exact terms  | 04:49 "The single point release harness holds two chutes"                          |
|                        | `how do they land in trees`                                           | paraphrase   | 05:09 "a timber landing where the chute catches firmly on a tree"                  |
| VID-0005 Market Street | `San Francisco cable car 1906`, `Market Street before the earthquake` | metadata     | the work, by its record; no transcript, no moments                                 |

On demo's 500k load-test works, paraphrase queries also meet the images; if one crowds a film
out of the top 3, the same query filtered to _Moving Images: Demo_ isolates the effect. Exact
phrases and names are the safest live queries.
