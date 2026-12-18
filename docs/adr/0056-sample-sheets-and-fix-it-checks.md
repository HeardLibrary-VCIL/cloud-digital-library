# 0056. Offer sample ingest sheets in the staff UI and say how to fix what the validator refuses

- **Status:** Accepted
- **Date:** 2026-12-07
- **Deciders:** project lead (board: "b then d", "yes, public-domain samples are fine", "three by type +
  all-columns (as drafted)", "keep refusing, add did-you-mean", "warn when free text splits");
  core team
- **Slice:** follow-up to S5a and S9 (ADR 0023, ADR 0028); amends ADR 0023 (row warnings)

## Context

CU Boulder's library staff, ingesting with the batch screens, asked about "the schema": the ingest
sheet of ADR 0023. The sheet has one set of columns for every work type: 10 sheet columns
(`packages/ingest/src/sheet.ts`) and the 55 profile columns of ADR 0012. A work's type changes
only `work_type`, the formats its access files may have (`media.ts`), whether `captions` may be
used, and the usual `typeOfResource`. There was no sample sheet and no staff-facing description
of the columns beyond one line of the upload panel. A scout run through the real validator
showed what refuses CU's sheets: headers that are not the profile's dotted names, dates that are
not EDTF (`c1898`, Excel's `2/22/1912`), relator words and language names instead of codes,
`https` or `/page/` rightsstatements URIs, misaligned `|` repeats, Excel's plain "CSV" encoding,
and stray cells. A `|` inside an abstract or a note split it into two values without a word.

## Decision

**Sample sheets ship with the staff UI.** `packages/admin-ui/public/templates/` holds three
sample sheets by kind of work (`ingest-sheet-images.csv`: a photograph, a poster with an access
JPEG and a preservation TIFF, a book as page images; `ingest-sheet-video-audio.csv`: a film with
its original as preservation file, a recording with captions; `ingest-sheet-documents.csv`: a
PDF with its page masters as a preservation file), `ingest-sheet-all-columns.csv` (every column
the validator accepts, no rows) and `ingest-sheet-guide.md` (how rows make works, the `|` rule,
each column, what differs by type, saving from Excel, the common errors and their fixes). The
records are the demo's public-domain Library of Congress records and CU's _Smoke jumpers_
(NoC-US), with `SAMPLE-` accession numbers. The CSVs are UTF-8 with a byte order mark, so Excel
opens accented text correctly. The batch upload panel links them (`SheetSamples`) as downloads.

They are **static files of the UI**, deployed with it (`no-cache`, like `config.json`) and, like
the rest of the UI's files, readable without signing in: the project lead approved that for
public-domain samples. Nothing else about the stage's sign-in or exposure changes.

**They cannot drift:** `packages/ingest/test/sheet-templates.test.ts` runs each sample through
`validateBatch` (PGlite, in-memory storage, a fixture of the right kind for every file it names)
and fails unless it is valid; it also checks that the all-columns sheet lists exactly
`INGEST_COLUMNS` and `PROFILE_COLUMNS`, and that the samples cover every work type.

**The checks say how to fix what they refuse.** What the validator accepts does not change, and
an unknown header still refuses the whole sheet. The messages change:

- A refused cell that is a common near miss ends with the value meant: `did you mean "1898~"?`
  for an EDTF date written `c1898`, `[1929]`, `2/22/1912`, `Feb. 22, 1912`, `1920s` or
  `1920-1929`; `"eng"` for `English`, `en` or `ENG`; `"pht"` for `Photographer` (from the seeded
  MARC relator labels, which `@cdl/db` passes to `rowToRecord` as `relatorCode`), `PHT` or a
  relator URI; the `http://rightsstatements.org/vocab/<ID>/1.0/` form of an `https`, `www.` or
  `/page/` statement URI or a bare statement id, and a Creative Commons license URI without
  `legalcode`; the exact spelling of a controlled value (`Personal` → `personal`, `Image` →
  `image`, role `a` → `A`). The hints live in `packages/domain/src/hints.ts` and never suggest a
  value the profile would refuse.
- A controlled column now lists its values (`must be one of …`) instead of zod's `Invalid option`.
- An unknown header names the column it most likely means (same name in another case or
  punctuation, the last part of a dotted name, a group's main column, or a near spelling) and
  says headers are case-sensitive.
- Misaligned `|` repeats say how to line them up; a row whose cells do not match the header, or
  an unclosed quote, names its spreadsheet row instead of csv-parse's text; a sheet that is not
  UTF-8 names its first such line and the Excel "CSV UTF-8" save option.

**A `|` that splits free text is a warning, not an error.** When `abstract`, `note.value` (unless
`note.type` splits too, so each note has its type) or `physicalDescription.note` splits into
several values on a describing row, the row gets a `free-text-split` warning saying to write `\|`
if the bar belongs to the text. Warnings (`WARNINGS` in `rules.ts`) never make a row invalid;
they are stored with the row in `data.warnings` (no migration: `data` is `jsonb`), returned by
the rows API in `IngestRowData.warnings`, and shown with the row's problems, marked "Warning".
Approval is unchanged. This amends ADR 0023, which had only errors.

## Alternatives considered

- **Templates generated by the Admin API from the column lists** — staff-only and drift-free for
  headers, but the example rows are hand-written either way, the access token lives in memory so
  a download needs a fetch and a `blob:` link, and it adds a route, OpenAPI and infra for little
  over a test.
- **Files in the repository's docs only** — nothing in the staff workflow points there.
- **Accepting unknown or wrongly-cased headers by mapping them** — the project lead kept refusing
  ("keep refusing, add did-you-mean"): a guessed column could put a value in the wrong field
  without a word.
- **Refusing a `|` in free text** — two abstracts or notes are valid MODS and sometimes meant;
  a warning lets staff decide.
- **One combined sheet** — CU's collections come one type at a time (LUNA exports), so a sheet
  per kind of work is the shorter place to start.

## Consequences

- A column or rule change that breaks a sample fails the build until the sample follows.
- The guide is a Markdown file to download, not a screen; an in-UI column guide is left for later.
- Every row error names a fix where one is known; the guide's error list shows the new messages.
- A sample sheet must also pass without warnings (`sheet-templates.test.ts`).
- Warnings are advisory only: nothing counts them, and a valid batch with warnings is approved as
  before.
