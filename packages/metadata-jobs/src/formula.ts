/**
 * Spreadsheet formula injection (CSV injection, OWASP): a cell that starts with `=`, `+`, `-`,
 * `@`, a tab or a carriage return may run as a formula when a cataloger opens the export in a
 * spreadsheet. Exports prefix such cells with an apostrophe, which spreadsheets show as text,
 * and re-imports remove it again (ADR 0012 left this to S9; ADR 0027).
 *
 * The rule is reversible for every value: a value that already starts with apostrophes followed
 * by a trigger character (`'=x`) gets one more (`''=x`), so removing exactly one apostrophe from
 * any cell matching `'+<trigger>` restores what was exported.
 */

const NEEDS_QUOTE = /^'*[=+\-@\t\r]/;
const QUOTED = /^'+[=+\-@\t\r]/;

/** The cell as an export writes it. */
export function neutralizeFormula(cell: string): string {
  return NEEDS_QUOTE.test(cell) ? `'${cell}` : cell;
}

/** The value a re-imported cell stands for (cells are trimmed first, as the CSV mapping does). */
export function restoreFormula(cell: string): string {
  const trimmed = cell.trim();
  return QUOTED.test(trimmed) ? trimmed.slice(1) : trimmed;
}
