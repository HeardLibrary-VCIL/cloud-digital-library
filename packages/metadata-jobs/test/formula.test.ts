import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { neutralizeFormula, restoreFormula } from '../src/formula.js';

describe('formula injection', () => {
  it.each([
    ['=HYPERLINK("http://evil.example","click")', '\'=HYPERLINK("http://evil.example","click")'],
    ['+1+1', "'+1+1"],
    ['-2+3', "'-2+3"],
    ['@SUM(A1:A2)', "'@SUM(A1:A2)"],
    ['\t=1', "'\t=1"],
    ['\r=1', "'\r=1"],
    ["'=1", "''=1"],
    ["''+x", "'''+x"],
  ])('quotes %j as %j', (value, quoted) => {
    expect(neutralizeFormula(value)).toBe(quoted);
  });

  it.each(['Flatirons', '1910/1915', "O'Brien", "'quoted'", 'a=b', ' =not first', ''])(
    'leaves %j alone',
    (value) => {
      expect(neutralizeFormula(value)).toBe(value);
    },
  );

  it('undoes its own quoting for every trimmed value', () => {
    const trigger = fc.constantFrom('=', '+', '-', '@', "'", 'a', ' ', '|');
    const value = fc
      .array(fc.oneof(trigger, fc.string({ maxLength: 3 })), { maxLength: 8 })
      .map((parts) => parts.join('').trim());
    fc.assert(
      fc.property(value, (v) => {
        expect(restoreFormula(neutralizeFormula(v))).toBe(v);
      }),
      { numRuns: 2000 },
    );
  });

  it('trims cells before restoring them, as the CSV mapping does', () => {
    expect(restoreFormula("  '=1 ")).toBe('=1');
    expect(restoreFormula(' plain ')).toBe('plain');
  });
});
