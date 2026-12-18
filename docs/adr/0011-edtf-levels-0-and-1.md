# 0011. Support EDTF levels 0 and 1 with an in-repo parser

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team
- **Slice:** S2

## Context

Dates in the profile (`originInfo.dateCreated`, `dateIssued`) are EDTF (§6.5), and search needs
a year range per work for the year facet (§6.5 `work_documents`). Archival dates are often
approximate (`1898~`), uncertain (`1984?`), partly unknown (`19XX`) or ranges with open ends
(`1890/..`); those are all EDTF level 1. Level 2 adds per-component qualifiers, sets
(`[1667,1668]`), exponential years and significant digits, which catalogers rarely need and
which downstream harvesters (DPLA, OAI `oai_dc`) cannot use either. The npm `edtf` package is
BSD-2-Clause, pulls in a parser generator and returns `Date`-based objects; we need only
validation plus a year range.

## Decision

We accept EDTF **levels 0 and 1** and reject level 2, with a small dependency-free parser in
`packages/domain/src/edtf.ts`. It validates calendars (month lengths, leap years, time-zone
offsets), checks that intervals do not end before they start, and returns the inclusive range
of years a value can denote (`edtfYearRange`); qualifiers do not widen the range, open or
unknown ends are `null`, seasons stay inside their year.

## Alternatives considered

- **`edtf` (npm)** — full level 2, but more than we need, a heavier dependency for every Lambda
  that validates records, and its year arithmetic would still need wrapping.
- **Free-text dates plus a separate sort year** — easy for catalogers, but unvalidated and
  unusable for machine harvesting.

## Consequences

- LUNA dates such as "circa 1890" fail validation and are reported per row; catalogers rewrite
  them as `1890~`. The MODS importer maps `point="start"/"end"` and `qualifier` attributes to
  EDTF automatically (ADR 0013).
- If CU needs level 2 later, replace the parser behind the same `parseEdtf`/`edtfYearRange`
  functions and bump the profile version.
