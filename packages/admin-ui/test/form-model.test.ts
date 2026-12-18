import { describe, expect, it } from 'vitest';
import {
  getAt,
  moveAt,
  pointerOf,
  prune,
  setAt,
  shapeOf,
  summaryOf,
  validate,
} from '../src/profile/form-model.js';

describe('profile form model', () => {
  it('reads and writes nested values immutably', () => {
    const record = { titleInfo: [{ title: 'A' }] };
    const next = setAt(record, ['titleInfo', 0, 'subTitle'], 'B');
    expect(next).toEqual({ titleInfo: [{ title: 'A', subTitle: 'B' }] });
    expect(record).toEqual({ titleInfo: [{ title: 'A' }] });
    expect(getAt(next, ['titleInfo', 0, 'subTitle'])).toBe('B');
    expect(getAt(next, ['missing', 3])).toBeUndefined();
    expect(setAt(next, ['titleInfo', 0, 'subTitle'], undefined)).toEqual(record);
    expect(setAt({ a: ['x', 'y'] }, ['a', 0], undefined)).toEqual({ a: ['y'] });
    expect(setAt(undefined, ['originInfo', 'place', 0], 'Boulder')).toEqual({
      originInfo: { place: ['Boulder'] },
    });
  });

  it('moves array items within bounds', () => {
    const value = { note: [{ value: '1' }, { value: '2' }, { value: '3' }] };
    expect(moveAt(value, ['note'], 0, 1)).toEqual({
      note: [{ value: '2' }, { value: '1' }, { value: '3' }],
    });
    expect(moveAt(value, ['note'], 0, -1)).toBe(value);
    expect(moveAt(value, ['note'], 2, 1)).toBe(value);
  });

  it('prunes what the profile treats as absent', () => {
    expect(
      prune({
        titleInfo: [{ title: 'A', subTitle: '  ' }],
        abstract: ['', ''],
        originInfo: { place: [''] },
        note: [{}],
      }),
    ).toEqual({ titleInfo: [{ title: 'A' }] });
    expect(prune('')).toBeUndefined();
  });

  it('validates with the API validator and reports JSON pointers', () => {
    expect(validate({ titleInfo: [{ title: 'Fine' }] }).size).toBe(0);
    const errors = validate({
      titleInfo: [{ title: 'Fine' }],
      originInfo: { dateCreated: 'not a date' },
      name: [{ namePart: 'X', role: ['toolong'] }],
    });
    expect([...errors.keys()].sort()).toEqual(['/name/0/role/0', '/originInfo/dateCreated']);
    expect(validate({}).has('/titleInfo')).toBe(true);
  });

  it('names paths for errors and hints', () => {
    expect(pointerOf(['name', 2, 'role', 0])).toBe('/name/2/role/0');
    expect(pointerOf(['a/b', 'c~d'])).toBe('/a~1b/c~0d');
    expect(shapeOf(['name', 2, 'role', 0])).toBe('name[].role[]');
    expect(summaryOf({ namePart: 'Jane' })).toBe('Jane');
    expect(summaryOf({ kind: 'topic', value: 'Mountains' })).toBe('Mountains');
  });
});
