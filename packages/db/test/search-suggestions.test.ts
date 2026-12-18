import type { ModsRecord } from '@cdl/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCollectionWork,
  createCollection,
  createWork,
  MAX_SUGGESTIONS,
  refreshSearchSuggestions,
  rowsOf,
  suggestHeadings,
  suggestionWords,
  updateCollection,
  updateWork,
  type Suggestion,
  type Visibility,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * Suggestions while typing (S4, ADR 0053): headings of public works only, checked against the
 * current documents at read time, ranked as the keyword-search report's §5.4 measured them.
 */

const actor = { username: 'cataloger' };

let t: TestDatabase;
const ids: Record<string, string> = {};
let collectionId = '';
let hiddenCollectionId = '';

async function addWork(
  key: string,
  mods: ModsRecord,
  options: { visibility?: Visibility; published?: boolean } = {},
) {
  const created = await createWork(
    t.db,
    {
      accessionNumber: `SG-${key}`,
      mods,
      visibility: options.visibility ?? 'public',
    },
    actor,
  );
  const work =
    options.published === false
      ? created
      : await updateWork(t.db, created.id, 1, { published: true }, actor);
  ids[key] = work.id;
  return work;
}

const title = (text: string) => ({ titleInfo: [{ title: text }] });

beforeAll(async () => {
  t = await createTestDatabase();
  await addWork('oz', {
    titleInfo: [{ nonSort: 'The', title: 'wonderful Wizard of Oz' }],
    name: [{ type: 'personal', namePart: 'Baum, L. Frank' }],
    subject: [{ kind: 'topic', value: 'Fantasy fiction' }],
    genre: [{ value: 'Books' }],
  });
  await addWork('rabbit', {
    ...title("Little Jack Rabbit's big blue book"),
    subject: [{ kind: 'topic', value: 'Rabbits--Juvenile fiction' }],
  });
  for (const n of [1, 2, 3]) {
    await addWork(`lav${String(n)}`, {
      ...title(`Mount Wilson from the south ${String(n)}`),
      name: [{ type: 'personal', namePart: 'Lavender, Dwight Garrigues' }],
      subject: [{ kind: 'geographic', value: 'Mount Wilson (Colo.)' }],
      genre: [{ value: 'Photographs' }],
    });
  }
  await addWork('untitled1', { ...title('Untitled'), genre: [{ value: 'Photographs' }] });
  await addWork('untitled2', { ...title('Untitled'), genre: [{ value: 'Photographs' }] });
  await addWork('pike', {
    ...title("Pike's Peak from Gateway, Colorado"),
    subject: [{ kind: 'geographic', value: 'Pikes Peak (Colo.)' }],
    genre: [{ value: 'Photochrom prints' }],
  });
  await addWork('folk', {
    ...title('Songs of the hills'),
    subject: [{ kind: 'topic', value: 'Folk music' }],
    name: [{ type: 'personal', namePart: 'Folkes, Martin' }],
  });
  // Never public: a draft, a private work and a public collection's private member.
  await addWork(
    'draft',
    {
      ...title('Wonder secret draft memo'),
      subject: [{ kind: 'topic', value: 'Wonder confidential subject' }],
      name: [{ type: 'personal', namePart: 'Wondersecret, Ada' }],
    },
    { published: false },
  );
  await addWork(
    'private',
    {
      ...title('Rabbit private letters'),
      subject: [{ kind: 'topic', value: 'Rabbit private subject' }],
    },
    { visibility: 'private' },
  );
  const collection = await createCollection(
    t.db,
    {
      slug: 'sg-photochrom',
      title: 'Colorado in Photochrom',
      published: true,
      visibility: 'public',
    },
    actor,
  );
  collectionId = collection.id;
  await addCollectionWork(t.db, collection.id, ids['pike'] ?? '', undefined, actor);
  const hidden = await createCollection(
    t.db,
    { slug: 'sg-wonder-hidden', title: 'Wonder hidden collection', published: false },
    actor,
  );
  hiddenCollectionId = hidden.id;
  await addCollectionWork(t.db, hidden.id, ids['oz'] ?? '', undefined, actor);
  await refreshSearchSuggestions(t.db);
}, 60_000);

afterAll(async () => {
  await t.close();
});

const labels = (suggestions: readonly Suggestion[]) => suggestions.map((s) => s.label);
const suggest = (q: string) => suggestHeadings(t.db, q);

async function version(id: string): Promise<number> {
  const [row] = rowsOf<{ version: number }>(
    await t.db.execute(sql`select version from works where id = ${id}::uuid`),
  );
  return row?.version ?? 0;
}

describe('suggestionWords', () => {
  it('reads the words, without quotes, parentheses, operators or a leading minus', () => {
    expect(suggestionWords('little jack r')).toEqual(['little', 'jack', 'r']);
    expect(suggestionWords('"Pike’s Peak" AND (sum')).toEqual(["Pike's", 'Peak', 'sum']);
    expect(suggestionWords('lion -wiz')).toEqual(['lion', 'wiz']);
    expect(suggestionWords('a')).toEqual([]);
    expect(suggestionWords('  " ( - ')).toEqual([]);
    expect(suggestionWords('a b c d e f g h i j')).toHaveLength(8);
  });
});

describe('suggestHeadings', () => {
  it('suggests headings whose words start with each typed word, with kind and works', async () => {
    expect(await suggest('lav')).toEqual([
      {
        kind: 'name',
        label: 'Lavender, Dwight Garrigues',
        value: 'Lavender, Dwight Garrigues',
        works: 3,
        workId: null,
      },
    ]);
    expect(labels(await suggest('little jack r'))).toEqual(["Little Jack Rabbit's big blue book"]);
    expect(labels(await suggest('wizard of o'))).toEqual(['The wonderful Wizard of Oz']);
    expect(labels(await suggest('rab'))).toEqual([
      'Rabbits--Juvenile fiction',
      "Little Jack Rabbit's big blue book",
    ]);
  });

  it('ranks headings that begin with the text first, then by kind, then by works', async () => {
    // "Mount Wilson (Colo.)" (a place since Facets v2, ADR 0054; 3 works) before the three
    // titles (one work each); nothing that only contains the words comes before one that begins
    // with them.
    const mount = await suggest('mount wil');
    expect(mount.map((s) => [s.kind, s.label])).toEqual([
      ['place', 'Mount Wilson (Colo.)'],
      ['title', 'Mount Wilson from the south 1'],
      ['title', 'Mount Wilson from the south 2'],
      ['title', 'Mount Wilson from the south 3'],
    ]);
    const photo = await suggest('photo');
    expect(photo.map((s) => [s.kind, s.label, s.works])).toEqual([
      ['genre', 'Photographs', 5],
      ['genre', 'Photochrom prints', 1],
      ['collection', 'Colorado in Photochrom', 1],
    ]);
  });

  it('names a collection by its id and current title', async () => {
    expect(await suggest('colorado in')).toEqual([
      {
        kind: 'collection',
        label: 'Colorado in Photochrom',
        value: collectionId,
        works: 1,
        workId: null,
      },
    ]);
  });

  it('opens a title held by one work, and searches for one held by several', async () => {
    const [oz] = await suggest('wonderful wiz');
    expect(oz?.workId).toBe(ids['oz']);
    const untitled = await suggest('untit');
    expect(untitled).toEqual([
      { kind: 'title', label: 'Untitled', value: 'Untitled', works: 2, workId: null },
    ]);
  });

  it('reads curly quotes and possessives as the documents do', async () => {
    for (const q of ['pike’s pe', "pike's peak", 'pikes pea']) {
      expect(labels(await suggest(q))).toEqual([
        'Pikes Peak (Colo.)',
        "Pike's Peak from Gateway, Colorado",
      ]);
    }
  });

  it('suggests folk headings, not words that start with folk elsewhere', async () => {
    expect(labels(await suggest('folk'))).toEqual(['Folk music', 'Folkes, Martin']);
    expect(labels(await suggest('folk mus'))).toEqual(['Folk music']);
  });

  it('never suggests a heading of a work that is not public', async () => {
    for (const q of ['wonder', 'wondersecret', 'confidential', 'secret draft', 'rabbit priv']) {
      const found = await suggest(q);
      expect(labels(found).join('|')).not.toMatch(/secret|confidential|private|hidden/i);
    }
    expect(labels(await suggest('wonder'))).toEqual(['The wonderful Wizard of Oz']);
    const [row] = rowsOf<{ n: number }>(
      await t.db.execute(sql`select count(*)::int as n from search_suggestions
        where label ~* 'secret|confidential|private|hidden'`),
    );
    expect(row?.n).toBe(0);
    expect((await suggest('wonder hid')).some((s) => s.value === hiddenCollectionId)).toBe(false);
  });

  it('drops the headings of a work made private since the refresh, without a refresh', async () => {
    const id = ids['folk'] ?? '';
    await updateWork(t.db, id, await version(id), { visibility: 'private' }, actor);
    try {
      expect(await suggest('songs of')).toEqual([]);
      expect(await suggest('folk')).toEqual([]);
    } finally {
      await updateWork(t.db, id, await version(id), { visibility: 'public' }, actor);
    }
    expect(labels(await suggest('folk'))).toEqual(['Folk music', 'Folkes, Martin']);
  });

  it('drops a collection made private since the refresh', async () => {
    const [row] = rowsOf<{ version: number }>(
      await t.db.execute(sql`select version from collections where id = ${collectionId}::uuid`),
    );
    const hidden = await updateCollection(
      t.db,
      collectionId,
      row?.version ?? 0,
      { visibility: 'private' },
      actor,
    );
    try {
      expect(await suggest('colorado in')).toEqual([]);
    } finally {
      await updateCollection(t.db, collectionId, hidden.version, { visibility: 'public' }, actor);
    }
    expect(labels(await suggest('colorado in'))).toEqual(['Colorado in Photochrom']);
  });

  it('drops a title changed since the refresh', async () => {
    const id = ids['rabbit'] ?? '';
    await updateWork(
      t.db,
      id,
      await version(id),
      {
        mods: {
          ...title('Renamed book'),
          subject: [{ kind: 'topic', value: 'Rabbits--Juvenile fiction' }],
        },
      },
      actor,
    );
    expect(labels(await suggest('little jack'))).toEqual([]);
    await refreshSearchSuggestions(t.db);
    expect(labels(await suggest('renamed'))).toEqual(['Renamed book']);
  });

  it('suggests nothing for one letter, nothing matching, or tsquery syntax', async () => {
    expect(await suggest('w')).toEqual([]);
    expect(await suggest('zzzz')).toEqual([]);
    for (const q of ["o'", 'a:* | b', '\\\\ & !', "'); drop table works; --", 'wiz:*']) {
      await expect(suggest(q)).resolves.toBeInstanceOf(Array);
    }
  });

  it('answers at most MAX_SUGGESTIONS headings', async () => {
    for (let i = 0; i < MAX_SUGGESTIONS + 3; i += 1) {
      await addWork(`many${String(i)}`, title(`Manyheadings ${String(i)}`));
    }
    await refreshSearchSuggestions(t.db);
    expect(await suggest('manyhead')).toHaveLength(MAX_SUGGESTIONS);
  });
});

describe('refreshSearchSuggestions', () => {
  it('skips a refresh when one that started later already read the changes', async () => {
    await refreshSearchSuggestions(t.db);
    const earlier = new Date(Date.now() - 60_000);
    expect(await refreshSearchSuggestions(t.db, { changedBefore: earlier })).toEqual({
      refreshed: false,
      headings: 0,
      written: 0,
      removed: 0,
    });
    const later = new Date(Date.now() + 60_000);
    const again = await refreshSearchSuggestions(t.db, { changedBefore: later });
    expect(again.refreshed).toBe(true);
    expect(again.headings).toBeGreaterThan(10);
  });

  it('writes only public headings, and none longer than a filter takes', async () => {
    await addWork('long', title(`Long ${'x'.repeat(600)}`));
    await refreshSearchSuggestions(t.db);
    const rows = rowsOf<{ kind: string; label: string }>(
      await t.db.execute(sql`select kind, label from search_suggestions order by kind, label`),
    );
    expect(rows.some((row) => row.label.startsWith('Long '))).toBe(false);
    expect(rows.filter((row) => row.kind === 'collection').map((row) => row.label)).toEqual([
      'Colorado in Photochrom',
    ]);
    expect(rows.map((row) => row.label).join('|')).not.toMatch(/secret|confidential|private/i);
  });

  it('writes only what changed: a new heading, a changed count, a heading gone (ADR 0055)', async () => {
    const stamped = async () =>
      new Map(
        rowsOf<{ key: string; works: number; at: string }>(
          await t.db.execute(sql`select kind || ':' || value as key, works, refreshed_at::text as at
            from search_suggestions`),
        ).map((row) => [row.key, row]),
      );
    await refreshSearchSuggestions(t.db);
    const unchanged = await refreshSearchSuggestions(t.db);
    expect(unchanged).toMatchObject({ refreshed: true, written: 0, removed: 0 });
    expect(unchanged.headings).toBe((await stamped()).size);

    const before = await stamped();
    const one = await addWork('diff-one', {
      ...title('Diffable heading one'),
      subject: [{ kind: 'topic', value: 'Diff topic' }],
    });
    await addWork('diff-two', {
      ...title('Diffable heading two'),
      subject: [{ kind: 'topic', value: 'Diff topic' }],
    });
    const added = await refreshSearchSuggestions(t.db);
    expect(added).toMatchObject({ written: 3, removed: 0, headings: unchanged.headings + 3 });
    const after = await stamped();
    expect(after.get('subject:Diff topic')?.works).toBe(2);
    // Rows that did not change keep the time of the refresh that last wrote them.
    for (const [key, row] of before) expect(after.get(key)?.at, key).toBe(row.at);

    await updateWork(t.db, one.id, await version(one.id), { visibility: 'private' }, actor);
    const changed = await refreshSearchSuggestions(t.db);
    expect(changed).toMatchObject({ written: 1, removed: 1, headings: unchanged.headings + 2 });
    const last = await stamped();
    expect(last.get('subject:Diff topic')?.works).toBe(1);
    expect(last.has('title:Diffable heading one')).toBe(false);
    expect(last.get('title:Diffable heading two')?.at).toBe(
      after.get('title:Diffable heading two')?.at,
    );
  });
});
