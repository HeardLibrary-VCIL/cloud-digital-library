# Ingest sheet guide

Sample sheets for batch ingest in the Cloud Digital Library staff site (**Batches → New batch →
Sheet and files**). Each sample is a working example: with files of the same names uploaded, it
passes validation as it is. Replace the `SAMPLE-` rows with your own.

| Template                       | Use it for                                                                                          | Example works                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `ingest-sheet-images.csv`      | photographs, prints, posters, maps; books and letters scanned as page images or one multi-page TIFF | a single photochrom; a poster with a JPEG access copy and a TIFF preservation master; a book of 3 page images (`paged`)       |
| `ingest-sheet-video-audio.csv` | films, video, sound recordings, with or without WebVTT captions                                     | CU's _Smoke jumpers_ (1949) with its access copy and its original as preservation file; a 1912 speech recording with captions |
| `ingest-sheet-documents.csv`   | PDFs (each page becomes a page of the work)                                                         | _The wonderful Wizard of Oz_ (1900) as a PDF, with its zipped page masters kept as a preservation file                        |
| `ingest-sheet-all-columns.csv` | every column the validator accepts (10 sheet columns, 55 MODS columns), no rows                     | none: add rows before uploading (a sheet without rows is refused)                                                             |

The descriptive (MODS) columns are the same for every type. What changes by type is `work_type`, the file
formats an access file may have, whether `captions` may be used, and the usual `typeOfResource`.
You can mix types in one sheet; the templates are separate only to keep each one short.

All example records are public domain in the US (Library of Congress records, and CU Boulder's own
_Smoke jumpers_), with the rights statement NoC-US.

## How a sheet is read

- **One row per file.** Rows with the same `work_accession_number` make one work, its files in sheet order.
- **The work is described once, on its first row**: `work_type`, `visibility`, `behavior` and every MODS
  column. Its other rows fill in only the file columns (`file_accession_number`, `filename`, `role`, `label`,
  and `captions`). Do not copy the title down to the other rows: each copied cell is an error.
- **Repeats are separated by `|`.** Columns of the same group line up by position: the 2nd value of
  `subject.value` goes with the 2nd of `subject.kind` and `subject.authority`. Every column of a group needs
  the same number of `|`-separated values (leave a value empty between bars: `lcsh||naf`).
- **`|` in free text splits it.** An abstract or note containing `|` becomes two abstracts or notes; validation
  warns about it (see Warnings) but accepts the row. Write `\|` for a literal bar (and `\;` in `name.role`,
  `\\` for a backslash).
- **Several roles for one name** are separated by `;` inside its `|` position: `name.role` `aut;ill|pht`.
- Headers are exact and case-sensitive (`titleInfo.title`, not `Title` or `titleinfo.title`); a column the
  validator does not know refuses the whole sheet.
- Empty cells mean "no value"; spaces around values are trimmed.

## Sheet columns

| Column                  | Required                                               | Where                             | Values                                                                                                                                            |
| ----------------------- | ------------------------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `work_accession_number` | yes, every row                                         | every row                         | one line, at most 200 characters; must not belong to an existing work                                                                             |
| `file_accession_number` | yes, every row                                         | every row                         | unique in the sheet and in the library                                                                                                            |
| `filename`              | yes, every row                                         | every row                         | the file's path below the folder you upload, exactly (case-sensitive): `little-jack-rabbit/0001.tif`. Letters, digits, space, `.` `_` `-` `(` `)` |
| `role`                  | yes, every row                                         | every row                         | `A` (access: shown to users) or `P` (preservation: kept, never shown). Capital letter. Every work needs at least one `A`                          |
| `label`                 | no                                                     | every row                         | what the file is: `Front cover`, `Reel 1`, `Side A` (at most 500 characters); shown as the page or item label                                     |
| `titleInfo.title`       | yes (the column), and a value on each work's first row | first row                         | the title                                                                                                                                         |
| `work_type`             | no (default `image`)                                   | first row                         | `image`, `video`, `audio`, `document` (lower case)                                                                                                |
| `visibility`            | no (default `private`)                                 | first row                         | `public`, `institution`, `private` (lower case). Publishing is a separate switch when you approve the batch                                       |
| `behavior`              | no                                                     | first row                         | `individuals` (separate images), `paged` (a book: shown in spreads), `continuous` (a scroll). PDFs read as `paged` anyway                         |
| `captions`              | no                                                     | `A` rows of video and audio works | a WebVTT file uploaded with the batch (first line `WEBVTT`, at most 10 MiB)                                                                       |
| `captions_language`     | no (default `en`)                                      | rows with `captions`              | a language tag: `en`, `es`, `fr`, `es-419`                                                                                                        |

Collections are not a sheet column: choose the collection (and whether to publish) when you approve the batch.

## What differs by type

| `work_type` | Access (`A`) files must be (checked from the content, not the extension)                  | Captions | Usual `typeOfResource`                                                     |
| ----------- | ----------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------- |
| `image`     | TIFF, JPEG, PNG, WebP, GIF, AVIF, JPEG 2000. A multi-page TIFF becomes one page per image | no       | `still image`; `text` for books and letters; `cartographic` for maps       |
| `video`     | MP4, QuickTime (MOV), Matroska (MKV), MPEG, AVI                                           | yes      | `moving image`                                                             |
| `audio`     | WAV, MP3, AAC (M4A/MP4), FLAC, AIFF                                                       | yes      | `sound recording`, `sound recording-musical`, `sound recording-nonmusical` |
| `document`  | PDF (not password-protected; at most 2,000 pages and 1 GiB)                               | no       | `text`                                                                     |

Preservation (`P`) files may be any format (camera raw, HEIC, ZIP, the original of a video). HEIC/HEIF and camera
raw images can only be `P` files: add a TIFF or JPEG access copy. BMP, Photoshop, JPEG XL and SVG must be
converted before they can be access files.

A book can come three ways: one row per page image (`image`, `paged`, a `label` per page), one row for a
multi-page TIFF (`image`), or one row for a PDF (`document`).

## The MODS columns the templates use

| Column(s)                                                  | Values                                                                                                                                                                                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name.type`, `name.namePart`, `name.role`                  | type `personal`, `corporate`, `conference`, `family`; role a three-letter MARC relator code: `pht` photographer, `aut` author, `ill` illustrator, `spk` speaker, `pro` producer, `cng` cinematographer, `dsr` designer, `nrt` narrator |
| `typeOfResource`                                           | `text`, `cartographic`, `notated music`, `sound recording`, `sound recording-musical`, `sound recording-nonmusical`, `still image`, `moving image`, `three dimensional object`, `software, multimedia`, `mixed material`               |
| `genre.value`, `genre.authority`                           | a term and its source code (`lcgft`, `gmgpc`, `aat`, `lcsh`)                                                                                                                                                                           |
| `originInfo.dateCreated`, `originInfo.dateIssued`          | EDTF: `1912`, `1912-02`, `1962-02-22`, `1938~` (about 1938), `1929?` (uncertain), `192X` (1920s), `1920/1929` (range). Not `c1898`, `ca. 1900`, `[1912?]` or `2/22/1912`                                                               |
| `originInfo.place`, `originInfo.publisher`                 | text; several are separated by bars, as any repeat                                                                                                                                                                                     |
| `language`                                                 | ISO 639-2/B codes: `eng`, `spa`, `fre`, `ger` (not `English` or `en`)                                                                                                                                                                  |
| `physicalDescription.extent`, `abstract`                   | text; a bar in an abstract splits it in two (see "How a sheet is read")                                                                                                                                                                |
| `subject.kind`, `subject.value`, `subject.authority`       | kind `topic`, `geographic`, `temporal`, `name`; one heading per position                                                                                                                                                               |
| `relatedItem.type`, `relatedItem.title`, `relatedItem.url` | type `host` (the collection or finding aid it belongs to)                                                                                                                                                                              |
| `identifier.type`, `identifier.value`                      | `lccn`, `local`, `doi`, `uri`, ...                                                                                                                                                                                                     |
| `location.physicalLocation`, `location.shelfLocator`       | text                                                                                                                                                                                                                                   |
| `location.url.value`, `location.url.access`                | an http(s) URL; access `object in context`, `preview` or `raw object`                                                                                                                                                                  |
| `accessCondition.type`, `.value`, `.uri`                   | type `use and reproduction` or `restriction on access`; the URI exactly as `http://rightsstatements.org/vocab/NoC-US/1.0/` (http, `/vocab/`, trailing slash) or a creativecommons.org license URI                                      |

`ingest-sheet-all-columns.csv` lists the other 26 profile columns (title types and subtitles, authority URIs, form,
notes, digital origin, URL usage and notes, ...).

## Saving from Excel

- **Save as "CSV UTF-8 (Comma delimited)"**, not plain "CSV": plain CSV is not UTF-8, so as soon as the sheet
  has an accented letter or a curly quote (`Cañon`, `“`) the whole sheet is refused, and the message names the
  first line that has one.
- **Format the date columns as Text before typing**: Excel turns `1962-02-22` into `2/22/1962` and `1912-02`
  into `Feb-12`, which are not EDTF dates.
- A sheet may have at most 5,000 rows (10 MiB); each file may be at most 5 GiB. Split larger ingests into batches.

## Errors staff are most likely to see

Most messages end with the value meant (`did you mean "1898~"?`) when a cell is a common near miss. A sheet with
an unknown header is still refused, but the message names the column it most likely means. Each message below is
followed by its fix.

- `column Title: not a profile column; did you mean "titleInfo.title" or "relatedItem.title"? (headers are case-sensitive)`
  — rename the header exactly as in the templates.
- `column titleInfo.title: required column is missing` — add the column (copy a template's header row).
- `row 4 has 38 cells but the header row has 37: a comma outside quotes, or a cell added or deleted, shifts the row`
  — look on that row for a comma outside quotes, or a cell added or deleted.
- `a quoted cell starting on row 6 is never closed: add the missing "` — close the quote; inside a quoted cell,
  write `""` for a quote mark.
- `the sheet is not UTF-8 text (line 12 is the first that is not); in Excel, save it with Save As › "CSV UTF-8 (Comma delimited) (.csv)", not plain "CSV"`
  — see "Saving from Excel"; that line has the first accented letter or curly quote.
- `originInfo.dateCreated: must be an EDTF level 0 or 1 date (e.g. 1923, 1923-04, 192X, 1920/1929); did you mean "1898~"?`
  — `c1898` → `1898~`, `[1929]` → `1929?`, `2/22/1912` → `1912-02-22`, `1920s` → `192X`.
- `name.role, repeat 1: must be a three-letter MARC relator code such as pht; did you mean "pht"?`
  — `photographer` → `pht` (codes at id.loc.gov/vocabulary/relators).
- `language, repeat 1: must be an ISO 639-2/B code such as eng; did you mean "eng"?` — `English` or `en` → `eng`,
  `French` → `fre`.
- `subject.authority: has 2 values separated by "|" but other subject columns have 3: give every subject column 3, ...`
  — give every column of the group the same number of values, leaving empty ones between bars.
- `accessCondition.uri, repeat 1: must be a rightsstatements.org or creativecommons.org URI; did you mean "http://rightsstatements.org/vocab/NoC-US/1.0/"?`
  — use `http://rightsstatements.org/vocab/<ID>/1.0/` (`http`, `/vocab/`, the trailing slash).
- `name.type: must be one of "personal", "corporate", "conference", "family"; did you mean "personal"?`
  — controlled values are written exactly as listed, in lower case.
- `titleInfo.title: work X is described on row 5; leave this column empty on its other rows` — clear the copied
  cells on the work's later rows.
- `role: must be A (access copy, shown to users) or P (preservation copy, kept only); did you mean "A"?`
  — a capital `A` or `P`.
- `filename: was not uploaded; did you mean "boulder-colorado.tif"? (names are case-sensitive)` — match the name
  exactly; folder names count, the uploaded folder's own name does not.
- `filename: an access (A) file of an image work must be ..., but its content is application/pdf, which is an access file of a document work: check the work type`
  — set `work_type` to `document` (or `video`, `audio`) on the work's first row.
- `work_accession_number: a work with this accession number exists` — the work was already ingested (an earlier
  batch); use a new number or edit that work.

## Warnings

A warning does not stop the batch: the row stays valid and can be approved. It is shown with the row's problems,
marked **Warning**.

- `abstract: is split at "|" into 2 abstracts; if the "|" belongs to the text, write "\|" instead` — nothing to do
  if two abstracts were meant; otherwise write `\|` where the bar is part of the text and upload the sheet again.
  The same warning is given for `note.value` (unless `note.type` gives each note its own type) and
  `physicalDescription.note`.
