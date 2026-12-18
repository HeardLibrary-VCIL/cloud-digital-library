# 0013. MODS XML: deterministic export; lossy-with-warnings, XXE-safe import

- **Status:** Accepted
- **Date:** 2026-10-08
- **Deciders:** core team
- **Slice:** S2

## Context

The profile is serialized as MODS 3.8 for OAI-PMH (`mods` metadata format, S10), MODS zip
exports (S9) and archiving; MODS also arrives from LUNA and other systems. The plan (§6.5) asks
for a deterministic serializer and an XXE-safe parser, XSD-validated in tests. Real-world MODS
uses many elements and attributes outside CU's profile, and XML parsers have a history of
entity-expansion and external-entity vulnerabilities.

## Decision

- **Export** builds the XML directly from the record in a fixed element and attribute order
  (profile order), two-space indentation, LF line ends, `encoding="edtf"` on dates and
  `keyDate="yes"` on the first, roles with relator code, authority and URI, subject authority on
  `<subject>`. Characters that XML readers would normalize away (`\r` in text; tab and line
  breaks in attributes) are written as character references, so parsing restores them.
- **Import** uses `@xmldom/xmldom` (pure JS, no network or file access) behind a guard that
  rejects any `<!DOCTYPE` or `<!ENTITY` before parsing and caps documents at 10 MB. MODS needs
  no DTD, so this closes XXE, parameter-entity and expansion-bomb attacks in one rule.
- Import is **lossy with warnings**: anything outside the profile is dropped and reported with
  its document path (`/mods/name[1]/role[3]`), then the result goes through `validateRecord`.
  Known variants are mapped rather than dropped: `point="start"/"end"` dates → EDTF interval,
  `qualifier="approximate"/"questionable"` → `~`/`?`, multi-component subjects → one subject per
  component, role text with a relator `valueURI` → code, `usage="primary display"` → `primary`,
  `useAndReproduction` → `use and reproduction`, several `namePart`s → joined with `, `.
- Tests validate the golden documents, a collection and 200 generated records against the
  MODS 3.8 XSD with libxml2 (xmllint-wasm); the XSDs are vendored test fixtures.

## Alternatives considered

- **fast-xml-parser** — fast, but not namespace-aware, so `mods:`-prefixed and default-namespace
  documents need ad-hoc prefix handling.
- **libxml2 bindings at runtime** — native modules conflict with the no-Docker, esbuild-only
  Lambda packaging (§4).
- **Rejecting documents with unsupported content** — safest for fidelity, but every LUNA record
  carries some (e.g. `recordInfo`), so nothing would import.

## Consequences

- Same record, same bytes: exports diff cleanly and OAI-PMH responses are cacheable.
- Import reports are explicit about what was lost; the batch UI (S9) can show the warnings.
- Data that matters to CU but is dropped today becomes a profile change (ADR 0010), not a
  parser tweak.
