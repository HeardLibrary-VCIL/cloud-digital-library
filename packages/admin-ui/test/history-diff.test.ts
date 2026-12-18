import { describe, expect, it } from 'vitest';
import {
  diffSnapshots,
  fieldName,
  flattenSnapshot,
  summarize,
} from '../src/pages/work/history-diff.js';

const v1 = {
  id: 'w',
  version: 1,
  updatedAt: '2026-10-09T13:03:00.000Z',
  visibility: 'private',
  published: false,
  yearStart: 1899,
  mods: {
    titleInfo: [{ title: 'Marshall Pass, Colorado' }],
    originInfo: { dateCreated: '1899' },
    subject: [{ kind: 'topic', value: 'Railroads' }],
  },
};

describe('history diff', () => {
  it('flattens a snapshot to MODS paths numbered from 1, without bookkeeping', () => {
    expect([...flattenSnapshot(v1)]).toEqual([
      ['visibility', 'private'],
      ['published', 'false'],
      ['titleInfo[1].title', 'Marshall Pass, Colorado'],
      ['originInfo.dateCreated', '1899'],
      ['subject[1].kind', 'topic'],
      ['subject[1].value', 'Railroads'],
    ]);
  });

  it('reports added, removed, changed and unchanged fields', () => {
    const v2 = {
      ...v1,
      version: 2,
      published: true,
      mods: {
        titleInfo: [{ title: 'Marshall Pass, Colorado' }],
        originInfo: { dateCreated: '1899~' },
        abstract: ['A narrow-gauge train at the summit.'],
      },
    };
    const changes = diffSnapshots(v1, v2);
    expect(changes.filter((c) => c.kind !== 'unchanged')).toEqual([
      { path: 'published', kind: 'changed', before: 'false', after: 'true' },
      { path: 'originInfo.dateCreated', kind: 'changed', before: '1899', after: '1899~' },
      { path: 'abstract[1]', kind: 'added', after: 'A narrow-gauge train at the summit.' },
      { path: 'subject[1].kind', kind: 'removed', before: 'topic' },
      { path: 'subject[1].value', kind: 'removed', before: 'Railroads' },
    ]);
    expect(changes.filter((c) => c.kind === 'unchanged').map((c) => c.path)).toEqual([
      'visibility',
      'titleInfo[1].title',
    ]);
    expect(summarize(changes, false)).toBe(
      'Published; added abstract; changed origin; removed subjects',
    );
  });

  it('treats the first version as all added and names it Created', () => {
    const changes = diffSnapshots(undefined, v1);
    expect(changes.every((c) => c.kind === 'added')).toBe(true);
    expect(summarize(changes, true)).toBe('Created');
  });

  it('says when a version changed no fields', () => {
    const changes = diffSnapshots(v1, { ...v1, version: 2 });
    expect(summarize(changes, false)).toBe('Saved without field changes');
  });

  it('names fields in words and shortens long lists', () => {
    expect(fieldName('titleInfo[1].title')).toBe('title');
    expect(fieldName('physicalDescription.extent')).toBe('physical description');
    expect(fieldName('someNewField')).toBe('some new field');
    const changes = diffSnapshots(v1, {
      ...v1,
      visibility: 'public',
      mods: {
        titleInfo: [{ title: 'Marshall Pass' }],
        originInfo: { dateCreated: '1900' },
        subject: [{ kind: 'topic', value: 'Trains' }],
      },
    });
    expect(summarize(changes, false)).toBe('Changed visibility, title and 2 more fields');
  });
});
