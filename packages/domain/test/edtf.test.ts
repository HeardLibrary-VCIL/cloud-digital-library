import { describe, expect, it } from 'vitest';
import { edtfYearRange, isEdtf, parseEdtf } from '../src/index.js';

describe('EDTF', () => {
  it.each([
    // [value, level, start year, end year]
    ['1985', 0, 1985, 1985],
    ['1985-04', 0, 1985, 1985],
    ['1985-04-12', 0, 1985, 1985],
    ['2000-02-29', 0, 2000, 2000],
    ['0000', 0, 0, 0],
    ['-0044', 0, -44, -44],
    ['1985-04-12T23:20:30', 0, 1985, 1985],
    ['1985-04-12T23:20:30Z', 0, 1985, 1985],
    ['1985-04-12T23:20:30-04:00', 0, 1985, 1985],
    ['1985-04-12T23:20:30+05', 0, 1985, 1985],
    ['1964/2008', 0, 1964, 2008],
    ['2004-06/2006-08', 0, 2004, 2006],
    ['2004-02-01/2005-02-08', 0, 2004, 2005],
    ['2004-06-01/2004-06-01', 0, 2004, 2004],
    ['Y170000002', 1, 170000002, 170000002],
    ['Y-170000002', 1, -170000002, -170000002],
    ['2001-21', 1, 2001, 2001],
    ['2001-24', 1, 2001, 2001],
    ['1984?', 1, 1984, 1984],
    ['2004-06~', 1, 2004, 2004],
    ['2004-06-11%', 1, 2004, 2004],
    ['201X', 1, 2010, 2019],
    ['20XX', 1, 2000, 2099],
    ['2004-XX', 1, 2004, 2004],
    ['1985-04-XX', 1, 1985, 1985],
    ['1985-XX-XX', 1, 1985, 1985],
    ['1985-04-12/', 1, 1985, null],
    ['/1985-04-12', 1, null, 1985],
    ['1985-04-12/..', 1, 1985, null],
    ['../1985-04', 1, null, 1985],
    ['1984~/2004-06', 1, 1984, 2004],
    ['1984?/2004%', 1, 1984, 2004],
    ['19XX/20XX', 1, 1900, 2099],
    ['2004-06/2004', 0, 2004, 2004],
  ] as const)('accepts %s (level %i, years %s..%s)', (value, level, start, end) => {
    const result = parseEdtf(value);
    expect(result.ok && result.level).toBe(level);
    expect(edtfYearRange(value)).toStrictEqual({ start, end });
  });

  it.each([
    ['', 'empty'],
    ['85', 'two-digit year'],
    ['1985-13', 'month 13'],
    ['1985-00', 'month 00'],
    ['1985-02-30', 'no 30 February'],
    ['1900-02-29', '1900 is not a leap year'],
    ['1985-04-31', 'April has 30 days'],
    ['-0000', 'negative zero'],
    ['1985-04-12T24:00:00', 'hour 24'],
    ['1985-04-12T23:60:00', 'minute 60'],
    ['1985-04-12T23:20:30+15:00', 'offset beyond +14'],
    ['1985-04T23:20:30', 'time on a month'],
    ['1985/1984', 'interval ends before it starts'],
    ['2004-06/2004-05', 'interval ends before it starts (months)'],
    ['2004-06-02/2004-06-01', 'interval ends before it starts (days)'],
    ['/', 'two unknown ends'],
    ['../..', 'two open ends'],
    ['1985/1986/1987', 'two slashes'],
    ['2001-25', 'season 25 is level 2'],
    ['2001-21-01', 'a season with a day'],
    ['1985-XX-12', 'specified day in an unspecified month (level 2)'],
    ['19XX-12', 'month on an unspecified year (level 2)'],
    ['1XXX', 'three unspecified digits (level 2)'],
    ['Y1985', 'Y-years need more than four digits'],
    ['?1985', 'leading qualifier (level 2)'],
    ['1985-?04', 'component qualifier (level 2)'],
    ['{1985,1986}', 'set (level 2)'],
    ['[1667,1668]', 'one of a set (level 2)'],
    ['1985-04-12T23:20:30?', 'qualified date and time'],
    ['circa 1890', 'free text'],
    [' 1985', 'leading space'],
  ])('rejects %j (%s)', (value) => {
    expect(isEdtf(value)).toBe(false);
    expect(edtfYearRange(value)).toBeUndefined();
    const result = parseEdtf(value);
    expect(!result.ok && result.error).toBeTypeOf('string');
  });

  it('describes interval ends', () => {
    expect(parseEdtf('1985/..')).toStrictEqual({
      ok: true,
      level: 1,
      value: {
        type: 'interval',
        start: { type: 'date', minYear: 1985, maxYear: 1985 },
        end: { type: 'open' },
      },
    });
    expect(parseEdtf('/1985?')).toMatchObject({
      ok: true,
      value: { start: { type: 'unknown' }, end: { qualifier: '?' } },
    });
  });
});
