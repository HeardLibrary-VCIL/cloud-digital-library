# @cdl/importers

Converters from other systems' metadata exports to CDL ingest batches. So far: **LUNA** CSV
exports (the MODS-based schemas of a LUNA digital library) to the MODS profile of
[@cdl/domain](../domain/README.md), written as an ingest sheet (ADR 0023) for the batch API.
A development tool: nothing deployed imports it.

```sh
npm run luna -w @cdl/importers -- convert <export.csv> --out <dir>   # records, MODS, report, sheet
npm run luna -w @cdl/importers -- fetch <dir> --collection <LUNA collection id> [--sample 40]
npm run luna -w @cdl/importers -- sheet <dir> --visibility public    # <dir>/batch: sheet.csv, files/
npm run demo -- batch --stage <stage> --dir <dir>/batch --key <key> --label <label> --collection <dir>/collection.json
```

Keep `<dir>` outside the repository (or under the ignored `.cache/`): it holds the export's
catalog data and its media. Only synthetic fixtures are committed (`test/fixtures`). For a
walk-through from an export to a collection on a stage, see
[Importing LUNA exports into a stage](#importing-luna-exports-into-a-stage).

## convert

Reads the export (RFC 4180, BOM optional, cells with newlines and quotes), recognises its
schema by its columns (or `--schema`) and converts every row with that schema's **declarative
column mapping** ([src/luna/mapping.ts](src/luna/mapping.ts)): each rule names what it builds
(title, name, subject of a kind, genre, rights, ...) and the columns it reads by role, as exact
headers or patterns whose named groups (`n`, LUNA's repeat number) tell occurrences of a
repeated field apart. Every column is claimed by exactly one rule; `skip` rules say why a
column is left out. Writes to `<dir>`:

| File           | What                                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `records.json` | each record: accession number, LUNA record id, media file name, label, MODS record                                                                                     |
| `mods.xml`     | the records as a MODS 3.8 `modsCollection`                                                                                                                             |
| `report.md`    | counts, failed rows, **unmapped** columns (count and examples), skipped columns with reasons, value warnings by kind with examples, and what each mapped column became |
| `report.json`  | the same, plus XSD errors and round-trip differences                                                                                                                   |
| `sheet.csv`    | an ingest sheet with one access file per record (the LUNA file name), visibility `private`                                                                             |

Each record passes `validateRecord`, the MODS 3.8 XSD (the schemas vendored in
`packages/domain/test/xsd`) and both round trips (MODS XML and sheet columns give the same
record back); the command exits non-zero otherwise. Values are converted, not guessed: dates
become EDTF (`8/12/1931` → `1931-08-12`, a supplied `[1929]` → `1929?`), role terms MARC
relator codes, authority URIs authority codes (Getty `/page/` URLs become their linked-data
URIs, `GNIS: <id>` the GNIS feature page), language names and ISO 639-1 codes ISO 639-2/B,
quoted rightsstatements.org texts their URIs, and UTF-8 text that was once read as
Windows-1252 (`â€œin and outâ€`, even twice: `dÃƒÂ©tente`) is repaired back to `“in and out”`
and `détente`. A value that cannot be converted is kept as a
note where the profile has a place for it (an undated date) or left out, and every such case
is counted in the report.

| Schema   | Recognised by                                         | Example collection (work type)                    |
| -------- | ----------------------------------------------------- | ------------------------------------------------- |
| `vra`    | `Work Title#1`, `Work Agent Name#1`, `Image Rights#1` | CU's Dwight Garrigues Lavender Collection (image) |
| `pbcore` | `title#1`, `contributor#1`, `formatMediaType#1`       | CU's Conference on World Affairs audio (audio)    |
| `mods`   | `Title#1`, `Name#1`, `Name Role Term Text#1`          | CU's Soundscapes of the People (video)            |

What the profile has no element for is kept as a note: relations other than the host
collection (`related item` notes), PBCore title series (`series`), inscriptions, timecodes.
Accession numbers are the media file names without their extension (`--prefix` adds one).

## fetch

Lists the LUNA collection through LUNA's public search API (`/luna/servlet/as/search`) and
downloads each record's media into `<dir>/files`, matched by LUNA record id: images as JPEG at
full width from LUNA's IIIF Image API, a LUNA "book" as its page images (from its IIIF
manifest, a paged work), audio and video as the files LUNA serves. One request per 10 s
(`--delay`, LUNA's `robots.txt` crawl delay); the record pages themselves sit behind a
reCAPTCHA and are never fetched. `--sample N` takes N records spread evenly over the export,
`--only A,B` the named ones (by accession number), `--max-bytes` skips larger media (the batch
upload takes files up to 5 GiB). A request is retried three times; a download that stalls for two
minutes is aborted and retried. Rerunning resumes: finished files and records are skipped;
`fetched.json` lists what is there, `fetch-skipped.json` what is not and why. An MP3 that starts
with NUL bytes before its first frame (LUNA serves some like that, and no content sniffer
recognises them) is saved without them, which changes no audio; `fetched.json` records it.

## sheet

Writes `<dir>/batch/sheet.csv` for the fetched records (pages as one work's files, numbered
`<work>-01`, ...) with hard links to their files in `<dir>/batch/files`, ready for
`npm run demo -- batch` or the staff UI's batch screens. `--chunk 26-75` takes only the 26th to
75th fetched record (in export order) into `<dir>/batch-26-75`, so a large set can go in several
batches. Each run also writes `<dir>/members.json`, every fetched record in export order, for
the collection. Choose the visibility the source's rights allow.

## Importing LUNA exports into a stage

The CU sample collections on the demo stage ([demo/README.md](../../demo/README.md#cu-sample-collections-demo-stage-only))
were loaded like this. Values in `<angle brackets>` are yours; never commit exports, media,
reports or credentials.

### 1. Prerequisites

- `npm ci` in the repository.
- The deployment target in the gitignored `cdl.local.json` at the repository root (account,
  region, profile, SSO session; see [Deploying](../../docs/deploying.md#deploy-to-your-own-aws-account)).
  `CDL_LOCAL_CONFIG=<path>` points at one elsewhere, e.g. a primary checkout's from a worktree.
- An AWS session for its profile: `aws sso login --sso-session <SSO_SESSION>` (the value in
  `cdl.local.json`). Every `npm run demo` command runs `scripts/aws-guard.sh` first.
- A staff login on the stage: `npm run demo` signs in as the users in the gitignored
  `.demo-credentials` at the repository root (written by `npm run demo -- users --stage <stage>`;
  copy an existing one there to reuse its passwords). Pass `--user <stage>-admin` (or `-editor`,
  which ingesting needs at least).
- A folder outside the repository for the work, `<work>`; one subfolder per export.

### 2. Put the export in place and convert it

```sh
mkdir -p <work>/input
cp <LUNA export>.csv <work>/input/
npm run luna -w @cdl/importers -- convert "<work>/input/<LUNA export>.csv" --out <work>/<name>
```

Read `<work>/<name>/report.md` before going on: it lists failed rows, **unmapped** columns (none
for the three CU schemas; a new LUNA schema needs rules in `src/luna/mapping.ts`), skipped
columns and why, and every value that was repaired, kept as a note or left out. The command
exits non-zero if a record fails the profile, the MODS 3.8 XSD or a round trip.

### 3. Fetch the media

```sh
caffeinate -i npm run luna -w @cdl/importers -- fetch <work>/<name> --collection '<LUNA collection id>'
```

The collection id is the last part of the collection's LUNA URL (`UCBOULDERCB1~70~70` in
`.../luna/servlet/UCBOULDERCB1~70~70`, which is where its DOI resolves). At one request per 10 s
plus the downloads, CU's 233 images took about 80 minutes. On a Mac, `caffeinate -i` keeps it from
idle-sleeping mid-run; if it stops anyway (sleep, network), run the same command again.

**Subsets.** For large audio or video sets fetch a representative subset: `--sample 40` spreads
40 over the export's order; for a deliberate choice, pick accession numbers (the media file name
without its extension, see `records.json`) that cover the collection's range of dates, names and
durations, and pass them with `--only <a>,<b>,...`. Add `--max-bytes 5368709120` for video: the
batch upload refuses files over 5 GiB.

### 4. Write the batch and ingest it into a collection

Write `<work>/<name>/collection.json`, the collection the works join (created if missing):

```json
{
  "slug": "<slug>",
  "title": "<collection title>",
  "description": "<description>",
  "published": true,
  "featured": false
}
```

Then:

```sh
npm run luna -w @cdl/importers -- sheet <work>/<name> --visibility public
caffeinate -i npm run demo -- batch --stage <stage> --user <stage>-admin \
  --dir <work>/<name>/batch --key <idempotency-key> --label "<batch label>" \
  --collection <work>/<name>/collection.json
```

`batch` uploads the sheet and files, validates, approves and waits for processing (images take
about a minute per 50; audio and video wait for MediaConvert, about 18 minutes for 40
recordings), then publishes the public works and adds them to the collection in sheet order.
Choose the visibility from the source's rights: `public` when the source publishes the items
openly, otherwise `institution` or `private`. The key makes it idempotent: rerun the same command
after a failure (an invalid batch is uploaded and validated again; a finished one is skipped).

**In chunks.** For a large set, ingest as the fetch goes, each chunk as its own batch with its own
key, and keep the collection's order across chunks with `--members`:

```sh
npm run luna -w @cdl/importers -- sheet <work>/<name> --visibility public --chunk 1-100
npm run demo -- batch --stage <stage> --user <stage>-admin --dir <work>/<name>/batch-1-100 \
  --key <key>-1-100 --label "<label>, 1-100" --collection <work>/<name>/collection.json \
  --members <work>/<name>/members.json
```

### 5. Check it

`npm run urls -- --stage <stage>` prints the staff UI and public site. In the staff UI, search
the collection (facets list its subjects, names and decades), open a work's Viewer (deep zoom;
audio and video play once MediaConvert has finished); on the public site, search and play the
same; `Exports` makes a MODS export of the collection to compare with `<work>/<name>/mods.xml`.

### Loading the Soundscapes videos later

Six Soundscapes interviews were chosen and downloaded but not ingested (`<work>/soundscapes`,
with `subset.json` listing them and `files/` holding 7.3 GB). With a fresh AWS session:

```sh
npm run luna -w @cdl/importers -- sheet <work>/soundscapes --visibility public
caffeinate -i npm run demo -- batch --stage demo --user demo-admin --dir <work>/soundscapes/batch \
  --key cu-soundscapes-v1-subset6 --label "CU sample: Soundscapes of the People, 6 of 46 interviews" \
  --collection <work>/soundscapes/collection.json
```

The upload holds each file in memory (the largest is 4.2 GB) and MediaConvert takes a while for
about six hours of video.

### Known issues

- **5 GiB per file.** The batch upload is a single presigned PUT, so files over 5 GiB are
  refused (24 of the 46 Soundscapes originals, up to 18.3 GB). Fetch them with `--max-bytes`
  and leave them out, or make smaller access copies first.
- **MP3s with NUL padding.** Some LUNA MP3s start with NUL bytes (417 in seven CWA recordings)
  and fail the batch's content check ("its content is not recognised"); `fetch` strips them. A
  file fetched before that repair existed can be redone by removing its record from
  `fetched.json` and fetching it again.
- **Windows-1252 mojibake.** Some LUNA cells hold UTF-8 that was read as Windows-1252, once or
  twice; `convert` repairs it and counts it in the report. The CU works on demo were ingested
  before this repair, so some of their text still shows it: update them through the staff UI
  (Exports → CSV of the collection, fix the cells, Imports) or work by work.
- **SSO expiry mid-run.** `npm run demo` signs in with the AWS profile at the start of each
  command; when the SSO session has expired it stops with "Token is expired". Sign in again
  (`aws sso login --sso-session <SSO_SESSION>`) and rerun the same command: the idempotency key
  and the resumable fetch pick up where they stopped.
- **The Mac going to sleep.** A sleeping laptop stops downloads and uploads (a stalled transfer
  is retried after two minutes once it wakes). Run long commands under `caffeinate -i` and keep
  it on power.
