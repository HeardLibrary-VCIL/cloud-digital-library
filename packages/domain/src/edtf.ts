/**
 * Extended Date/Time Format (EDTF, Library of Congress, ISO 8601-2:2019 profile), levels 0
 * and 1. Level 2 is rejected: the CU profile does not need it and catalogers rarely use it
 * (ADR 0011). The parser validates and yields a year range for search facets.
 *
 * Supported:
 * - Level 0: `1985`, `1985-04`, `1985-04-12`, `1985-04-12T23:20:30` (+ `Z` or `±hh:mm`),
 *   intervals `1964/2008`, `2004-06/2006-08`.
 * - Level 1: `Y170000002` / `Y-170000002`, seasons `2001-21`..`2001-24`, qualifiers
 *   `1984?`, `2004-06~`, `2004-06-11%`, unspecified digits `201X`, `20XX`, `2004-XX`,
 *   `1985-04-XX`, `1985-XX-XX`, interval ends unknown (`/2006`, `2004/`) or open
 *   (`../2006`, `2004/..`).
 */

export type EdtfQualifier = '?' | '~' | '%';

export interface EdtfDate {
  readonly type: 'date';
  /** Earliest and latest calendar year the value can denote. */
  readonly minYear: number;
  readonly maxYear: number;
  readonly qualifier?: EdtfQualifier;
}

export interface EdtfDateTime {
  readonly type: 'datetime';
  readonly minYear: number;
  readonly maxYear: number;
}

export type EdtfIntervalEnd = EdtfDate | { readonly type: 'open' } | { readonly type: 'unknown' };

export interface EdtfInterval {
  readonly type: 'interval';
  readonly start: EdtfIntervalEnd;
  readonly end: EdtfIntervalEnd;
}

export type EdtfValue = EdtfDate | EdtfDateTime | EdtfInterval;

export type EdtfParseResult =
  | { readonly ok: true; readonly value: EdtfValue; readonly level: 0 | 1 }
  | { readonly ok: false; readonly error: string };

/** Inclusive year range; `null` is an open or unknown end. */
export interface YearRange {
  readonly start: number | null;
  readonly end: number | null;
}

const DATE =
  /^(?<year>-?[0-9]{4}|[0-9]{3}X|[0-9]{2}XX)(?:-(?<month>[0-9]{2}|XX)(?:-(?<day>[0-9]{2}|XX))?)?(?<q>[?~%])?$/;
const LONG_YEAR = /^Y(?<year>-?[1-9][0-9]{4,})$/;
const DATETIME =
  /^(?<date>-?[0-9]{4}-[0-9]{2}-[0-9]{2})T(?<h>[0-9]{2}):(?<m>[0-9]{2}):(?<s>[0-9]{2})(?<tz>Z|[+-][0-9]{2}(?::[0-9]{2})?)?$/;

class EdtfError extends Error {}

function fail(message: string): never {
  throw new EdtfError(message);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

interface ParsedDate {
  readonly date: EdtfDate;
  readonly level: 0 | 1;
  /** Sortable yyyymmdd keys of the earliest and latest day the date can denote. */
  readonly minKey: number;
  readonly maxKey: number;
}

/** Month ranges for seasons 21-24, kept inside their year. */
const SEASON_MONTHS: Readonly<Record<number, readonly [number, number]>> = {
  21: [3, 5],
  22: [6, 8],
  23: [9, 11],
  24: [12, 12],
};

function dayKey(year: number, month: number, day: number): number {
  return year * 10_000 + month * 100 + day;
}

function parseDate(text: string): ParsedDate {
  const long = LONG_YEAR.exec(text);
  if (long?.groups) {
    const year = Number(long.groups['year']);
    if (!Number.isSafeInteger(year)) fail(`year out of range in "${text}"`);
    return {
      date: { type: 'date', minYear: year, maxYear: year },
      level: 1,
      minKey: dayKey(year, 1, 1),
      maxKey: dayKey(year, 12, 31),
    };
  }

  const match = DATE.exec(text);
  if (!match?.groups) fail(`"${text}" is not an EDTF level 0 or 1 date`);
  const { year: yearText = '', month: monthText, day: dayText, q } = match.groups;
  let level: 0 | 1 = q === undefined ? 0 : 1;

  let minYear: number;
  let maxYear: number;
  if (yearText.includes('X')) {
    level = 1;
    if (monthText !== undefined) fail(`"${text}": a year with unspecified digits takes no month`);
    const digits = yearText.replace(/X/g, '').length;
    const span = 10 ** (4 - digits);
    minYear = Number(yearText.replace(/X/g, '0'));
    maxYear = minYear + span - 1;
  } else {
    if (yearText === '-0000') fail(`"${text}": year -0000 is not allowed`);
    minYear = Number(yearText);
    maxYear = minYear;
  }
  let minKey = dayKey(minYear, 1, 1);
  let maxKey = dayKey(maxYear, 12, 31);

  if (monthText !== undefined) {
    if (monthText === 'XX') {
      level = 1;
      if (dayText !== undefined && dayText !== 'XX') {
        fail(`"${text}": a specified day needs a specified month (EDTF level 2)`);
      }
    } else {
      const month = Number(monthText);
      const isSeason = month >= 21 && month <= 24;
      if (isSeason) {
        level = 1;
        if (dayText !== undefined) fail(`"${text}": a season takes no day`);
      } else if (month < 1 || month > 12) {
        fail(`"${text}": month must be 01-12 (or season 21-24)`);
      }
      const [firstMonth, lastMonth] = SEASON_MONTHS[month] ?? [month, month];
      minKey = dayKey(minYear, firstMonth, 1);
      maxKey = dayKey(minYear, lastMonth, daysInMonth(minYear, lastMonth));
      if (dayText === 'XX') {
        level = 1;
      } else if (dayText !== undefined) {
        const day = Number(dayText);
        if (day < 1 || day > daysInMonth(minYear, month)) {
          fail(`"${text}": day ${dayText} does not exist in that month`);
        }
        minKey = dayKey(minYear, month, day);
        maxKey = minKey;
      }
    }
  }

  const date: EdtfDate =
    q === undefined
      ? { type: 'date', minYear, maxYear }
      : { type: 'date', minYear, maxYear, qualifier: q as EdtfQualifier };
  return { date, level, minKey, maxKey };
}

function parseDateTime(text: string): EdtfDateTime {
  const match = DATETIME.exec(text);
  if (!match?.groups) fail(`"${text}" is not an EDTF date and time`);
  const { date = '', h, m, s, tz } = match.groups;
  const { date: day } = parseDate(date);
  if (Number(h) > 23 || Number(m) > 59 || Number(s) > 59) fail(`"${text}": invalid time`);
  if (tz !== undefined && tz !== 'Z') {
    const [tzh = '', tzm = '00'] = tz.slice(1).split(':');
    if (Number(tzh) > 14 || Number(tzm) > 59) fail(`"${text}": invalid time zone offset`);
  }
  return { type: 'datetime', minYear: day.minYear, maxYear: day.maxYear };
}

interface ParsedEnd {
  readonly end: EdtfIntervalEnd;
  readonly level: 0 | 1;
  readonly minKey?: number;
  readonly maxKey?: number;
}

function parseIntervalEnd(text: string): ParsedEnd {
  if (text === '') return { end: { type: 'unknown' }, level: 1 };
  if (text === '..') return { end: { type: 'open' }, level: 1 };
  const { date, level, minKey, maxKey } = parseDate(text);
  return { end: date, level, minKey, maxKey };
}

function parse(text: string): { value: EdtfValue; level: 0 | 1 } {
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) fail(`"${text}": an interval has exactly one "/"`);
    const [startText = '', endText = ''] = parts;
    const start = parseIntervalEnd(startText);
    const end = parseIntervalEnd(endText);
    if (start.end.type !== 'date' && end.end.type !== 'date') {
      fail(`"${text}": at least one end of an interval must be a date`);
    }
    if (start.minKey !== undefined && end.maxKey !== undefined && start.minKey > end.maxKey) {
      fail(`"${text}": the interval ends before it starts`);
    }
    const level = start.level === 0 && end.level === 0 ? 0 : 1;
    return { value: { type: 'interval', start: start.end, end: end.end }, level };
  }
  if (text.includes('T')) return { value: parseDateTime(text), level: 0 };
  const { date, level } = parseDate(text);
  return { value: date, level };
}

/** Parses an EDTF level 0 or 1 string. */
export function parseEdtf(text: string): EdtfParseResult {
  try {
    const { value, level } = parse(text);
    return { ok: true, value, level };
  } catch (error) {
    if (error instanceof EdtfError) return { ok: false, error: error.message };
    throw error;
  }
}

export function isEdtf(text: string): boolean {
  return parseEdtf(text).ok;
}

function endYears(end: EdtfIntervalEnd): { min: number | null; max: number | null } {
  return end.type === 'date' ? { min: end.minYear, max: end.maxYear } : { min: null, max: null };
}

/**
 * The inclusive range of calendar years an EDTF value can denote, for year facets and
 * range filters. Qualifiers (`?`, `~`, `%`) do not widen the range. Returns `undefined` for
 * a string that is not valid EDTF.
 */
export function edtfYearRange(text: string): YearRange | undefined {
  const result = parseEdtf(text);
  if (!result.ok) return undefined;
  const { value } = result;
  if (value.type === 'interval') {
    return { start: endYears(value.start).min, end: endYears(value.end).max };
  }
  return { start: value.minYear, end: value.maxYear };
}
