# @cdl/domain

The CU MODS profile and everything that converts it: validation, EDTF dates, MODS 3.8 XML and
CSV. Pure TypeScript with no AWS dependencies; the admin API (S4), batch validator (S5a),
public API (S6–S10) and export/import jobs (S9) all build on it.

```ts
import { parseMods, readSheet, toModsXml, validateRecord, writeSheet } from '@cdl/domain';
```

## The profile (v0.1.0)

`ModsRecord` is the shape stored in `works.mods`: a JSON view of the MODS 3.8 subset CU
catalogs. It is authored in zod in [`src/profile.ts`](src/profile.ts) and emitted as JSON Schema
(draft 2020-12) to [`schema/mods-profile.schema.json`](schema/mods-profile.schema.json), the
document `GET /profile` serves ([ADR 0010](../../docs/adr/0010-mods-profile-in-zod.md)). After
changing the profile run `npm run emit-schema -w @cdl/domain`; a test fails while the committed
schema is stale.

| Field                 | Repeats | Contents                                                                        |
| --------------------- | ------- | ------------------------------------------------------------------------------- |
| `titleInfo`           | yes     | `type?` (absent = primary; exactly one primary), nonSort, title, subTitle, part |
| `name`                | yes     | `type?`, `namePart` (display form), `role[]` (MARC relator codes), authority    |
| `typeOfResource`      | yes     | MODS guideline values (`still image`, `text`, ...)                              |
| `genre`               | yes     | term + authority / authorityURI / valueURI                                      |
| `originInfo`          | no      | `dateCreated`, `dateIssued` (EDTF), `place[]`, `publisher[]`, `edition`         |
| `language`            | yes     | ISO 639-2/B codes                                                               |
| `physicalDescription` | no      | `extent[]`, `form[]` (terms), `internetMediaType[]`, `digitalOrigin`, `note[]`  |
| `abstract`            | yes     | text                                                                            |
| `note`                | yes     | `type?`, value                                                                  |
| `subject`             | yes     | `kind` (topic, geographic, temporal, name), value, `nameType?`, authority       |
| `relatedItem`         | yes     | `type: host`, title, identifier, url                                            |
| `identifier`          | yes     | `type?`, value                                                                  |
| `location`            | no      | `physicalLocation`, `shelfLocator`, `url[]` (value, usage, access, note)        |
| `accessCondition`     | yes     | `type`, statement and/or URI (rightsstatements.org or creativecommons.org)      |

Rules every record follows (enforced by `validateRecord`; the JSON Schema carries the
structural ones):

- **Canonical form.** Optional values are absent, never `""`, `[]`, `{}` or `null`, and text has
  no leading or trailing whitespace. Every record therefore has exactly one representation and
  round trips are identities.
- Text is XML-safe (no C0 controls except tab/LF/CR, no lone surrogates) and capped (2,000
  characters; 20,000 for abstracts and notes; 500 repeats per list).
- URIs are absolute `http(s)`; dates are EDTF level 0 or 1.

`validateRecord(value)` returns `{ ok: true, record }` or `{ ok: false, issues }`, each issue a
record path (`['name', 1, 'role', 0]`; `formatPath` renders `name[2].role[1]`) and a message.

## EDTF

`parseEdtf`, `isEdtf` and `edtfYearRange` cover EDTF levels 0 and 1 (dates, date-times,
intervals with open or unknown ends, `?` `~` `%`, `X` digits, seasons, `Y` years). Level 2 is
rejected ([ADR 0011](../../docs/adr/0011-edtf-levels-0-and-1.md)). `edtfYearRange('19XX')` is
`{ start: 1900, end: 1999 }`; open or unknown ends are `null`. This feeds the year facet.

## MODS XML

- `toModsXml(record)` / `toModsCollectionXml(records)`: deterministic MODS 3.8 (fixed element
  and attribute order, two-space indent, LF, trailing newline). Dates carry `encoding="edtf"`,
  roles carry the relator code, authority and URI. Output is validated against the MODS 3.8 XSD
  in tests.
- `parseMods(xml)` / `parseModsCollection(xml)`: XXE-safe reader (any `<!DOCTYPE` or `<!ENTITY>`
  is rejected before parsing; 10 MB cap). Anything outside the profile is **dropped with a
  warning** naming its document path, and the result is validated, so `ok: true` always holds a
  valid record. Common variants are mapped: `point="start"`/`"end"` dates become an EDTF
  interval, `qualifier="approximate"`/`"questionable"` become `~`/`?`, multi-component subjects
  are split, roles are read from codes or relator URIs, `usage="primary display"` becomes
  `primary` ([ADR 0013](../../docs/adr/0013-mods-xml-import-and-export.md)).

## CSV

Columns map 1:1 to profile paths ([ADR 0012](../../docs/adr/0012-csv-column-mapping.md)); the
full list is `PROFILE_COLUMNS`.

| Rule                                                 | Example                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------ |
| Header = profile path without positions              | `titleInfo.title`, `name.role`, `location.url.value`                     |
| `\|` separates repeats                               | `subject.value` = `Mines\|Colorado`                                      |
| Columns of one repeatable element align by position  | `name.namePart` = `Smith, Jo\|Acme`, `name.type` = `personal\|corporate` |
| A repeat inside a repeat (only `name.role`) uses `;` | `name.role` = `aut;pht\|pbl`                                             |
| `\|`, `;`, `\` inside a splitting column are escaped | `Pages 1\|2` is written `Pages 1\\                                       | 2`  |
| Single-valued columns are verbatim                   | `originInfo.dateCreated` = `1923-04/1923-06`                             |
| Cells and segments are trimmed; empty = absent       |                                                                          |

- `recordToRow` / `rowToRecord`: one record ⇄ `{ header: cell }`. Issues name the column and the
  1-based repeat, e.g. `{ column: 'name.role', repeat: 2, message }`.
- `readSheet(csv, { extraColumns })`: RFC 4180, UTF-8 with or without BOM; rejects unknown or
  duplicate headers and a missing `titleInfo.title`; skips blank rows; returns per-row results
  with the spreadsheet row number. `extraColumns` (e.g. `accession_number`, `file`) pass through
  for the batch validator.
- `readTable(csv, { extraColumns, requiredColumns })`: the same parsing and header checks without
  converting rows, for sheets whose rows are not all complete records (the ingest sheet
  describes a work only on its first row; `@cdl/ingest`).
- `writeSheet(rows, { extraColumns, omitEmptyColumns })`: CRLF, all profile columns in profile
  order by default. It does **not** neutralize spreadsheet formulas; the export job (S9) does.

## Tests

`npm test` from the repository root runs everything:

- golden records in [`test/golden`](test/golden) (synthetic until CU sends LUNA samples): JSON →
  MODS XML and → CSV must match the committed files byte for byte (`UPDATE_GOLDEN=1` rewrites
  them; review the diff);
- MODS 3.8 XSD validation with libxml2 (xmllint-wasm) against the vendored schemas in
  [`test/xsd`](test/xsd);
- fast-check properties: CSV → profile → MODS → profile is the identity, as are both halves.
