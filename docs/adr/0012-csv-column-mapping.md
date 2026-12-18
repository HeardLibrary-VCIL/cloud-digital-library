# 0012. Map CSV columns 1:1 to profile paths, aligned repeats, `|` and `;` separators

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team
- **Slice:** S2

## Context

Batch ingest (S5a), metadata export and re-import (S9) all exchange records as spreadsheets.
The plan (§6.5) fixes the principle: "CSV columns map 1:1 to profile paths, with `|` for
repeats". It leaves open how repeated _structured_ values (a name with a type, roles and an
authority URI) fit in flat columns, how to escape the separator, and how to report errors so a
cataloger can find the cell. Export followed by re-import must not change a record.

## Decision

- **Headers** are profile paths with array positions removed: `titleInfo.title`, `name.role`,
  `location.url.value`. The list is derived from the zod profile in profile order, so it cannot
  drift from it; unknown headers are an error (callers may declare extra columns such as
  `accession_number`).
- **Repeats** are separated by `|`. All columns under the same outermost repeatable element are
  **aligned by position**: segment _n_ of `name.namePart`, `name.type` and `name.role` describe
  the _n_-th name. Every non-empty cell of a group must have the same number of segments; an
  empty segment means "no value here".
- The only repeat inside a repeat in the profile, `name.role`, uses **`;`**. The profile allows
  at most this one nesting level (a lists-of-plain-values inside a repeat); column derivation
  throws if the profile ever nests deeper.
- **Escaping** applies only in columns that split: `\|`, `\;` and `\\` are literal characters;
  any other backslash stays as typed. Single-valued columns are taken verbatim.
- Cells and segments are trimmed; empty cells are absent values; blank rows are skipped.
- **Errors** carry the spreadsheet row, the column header and the 1-based repeat
  (`row 3, name.role, repeat 2: must be a three-letter MARC relator code`).
- Files are RFC 4180, UTF-8 (BOM accepted), written with CRLF.

## Alternatives considered

- **Indexed headers** (`name[1].namePart`, `name[2].namePart`) — unambiguous but the column set
  depends on the data, sheets get very wide and catalogers must renumber when inserting a name.
- **Compound cells** (`Smith, Jo (pht; aut) <naf:n123>`) — compact but a private mini-language
  that is hard to edit and to escape.
- **JSON in cells** — trivially lossless and unusable for catalogers.

## Consequences

- Profile → CSV → profile is the identity; property tests (fast-check) check it together with
  MODS round trips on generated records full of separators, quotes and non-Latin text.
- Catalogers must keep repeats aligned across a group's columns; misalignment is reported with
  the column and both counts.
- Formula-injection neutralization for downloads (`=`, `+`, `-`, `@` prefixes) is not part of
  the mapping; the export job adds it in S9, which must also make re-import undo it.
