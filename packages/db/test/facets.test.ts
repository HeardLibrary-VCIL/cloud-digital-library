import type { ModsRecord } from '@cdl/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contentChunks,
  createWork,
  facetValues,
  fileSets,
  mediaTranscripts,
  refreshBrowseFacets,
  rowsOf,
  searchWorks,
  updateWork,
  type FacetValue,
  type SearchRequest,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/**
 * Facets v2 (S3 of the search layer, ADR 0054): places apart from subjects, the Type facet (OR),
 * values grouped case-insensitively and shown in their most common spelling, and every value of
 * a facet over a search's keyword matches (`facetValues`, the "more" view).
 */

const actor = { username: 'cataloger' };
let t: TestDatabase;
const ids: Record<string, string> = {};

async function addWork(key: string, mods: Omit<ModsRecord, 'titleInfo'> & { title?: string }) {
  const { title, ...rest } = mods;
  const created = await createWork(
    t.db,
    {
      accessionNumber: `FV-${key}`,
      mods: { titleInfo: [{ title: title ?? key }], ...rest },
      visibility: 'public',
    },
    actor,
  );
  await updateWork(t.db, created.id, 1, { published: true }, actor);
  ids[key] = created.id;
  return created.id;
}

const topic = (value: string) => ({ kind: 'topic' as const, value });
const place = (value: string) => ({ kind: 'geographic' as const, value });

beforeAll(async () => {
  t = await createTestDatabase();
  await addWork('peak-photo', {
    title: "Pike's Peak from Gateway",
    typeOfResource: ['still image'],
    genre: [{ value: 'photographs' }],
    subject: [place('Pikes Peak (Colo.)'), topic('Mountains'), place('Paris (France)')],
  });
  await addWork('peak-print', {
    title: 'Summit of Pikes Peak',
    typeOfResource: ['still image'],
    genre: [{ value: 'photographs.' }],
    subject: [topic('Pikes Peak'), topic('mountains'), place('Paris (Tex.)')],
  });
  await addWork('peak-map', {
    title: 'Map of the Pikes Peak region',
    typeOfResource: ['cartographic'],
    genre: [{ value: 'photographs' }],
    subject: [place('Pikes Peak (Colo.)'), topic('Mountains '), topic('Musical  Instruments')],
  });
  await addWork('banjo', {
    title: 'Banjo',
    typeOfResource: ['three dimensional object'],
    subject: [topic('Folk (Music)'), topic('Music'), topic('Musical instruments')],
  });
  await addWork('song', {
    title: 'Folk song recording',
    typeOfResource: ['sound recording-nonmusical'],
    subject: [topic('Folk (Music)'), topic('Music')],
  });
  await addWork('band', {
    title: 'Brass band',
    typeOfResource: ['sound recording-musical'],
    subject: [topic('Music'), topic('Bands (Music)')],
  });
  await addWork('film', {
    title: 'Climbing film',
    typeOfResource: ['moving image'],
    subject: [topic('Mountaineering'), place('Colorado')],
  });
  for (const n of [1, 2, 3, 4, 5]) {
    await addWork(`music-${String(n)}`, {
      title: `Sheet music ${String(n)}`,
      typeOfResource: ['notated music'],
      subject: [topic('Music'), topic(`Composer ${String(n)}`)],
    });
  }
  // A film whose record never says "summit", but its transcript does.
  const [fileSet] = await t.db
    .insert(fileSets)
    .values({
      workId: ids['film'] ?? '',
      role: 'A',
      rank: 1,
      accessionNumber: 'FV-film-1',
      mediaKind: 'video',
      status: 'complete',
      sha256: 'f'.repeat(64),
      durationMs: 60_000,
    })
    .returning();
  const [transcript] = await t.db
    .insert(mediaTranscripts)
    .values({
      workId: ids['film'] ?? '',
      fileSetId: fileSet?.id ?? '',
      language: 'en-US',
      source: 'transcribe',
      status: 'complete',
      mediaSha256: 'f'.repeat(64),
      recipe: 'transcribe-v1',
    })
    .returning();
  await t.db.insert(contentChunks).values({
    workId: ids['film'] ?? '',
    fileSetId: fileSet?.id ?? '',
    transcriptId: transcript?.id ?? '',
    startMs: 0,
    endMs: 60_000,
    seq: 0,
    recipe: 'av-60s-v1',
    text: 'we reached the summit at noon',
    words: [],
    contentHash: 'e'.repeat(64),
  });
}, 60_000);

afterAll(async () => {
  await t.close();
});

const search = (request: Partial<SearchRequest>) => searchWorks(t.db, { limit: 50, ...request });
const titles = async (request: Partial<SearchRequest>) =>
  (await search(request)).hits.map((hit) => hit.title).sort();
const counts = (values: readonly FacetValue[]) =>
  Object.fromEntries(values.map((v) => [v.value, v.count]));

describe('facet values (migration 0023)', () => {
  it('groups by case, surrounding and repeated whitespace and a trailing period only', async () => {
    const keys = rowsOf<{ k: string }>(
      await t.db.execute(sql`select facet_key(v) as k from unnest(array[
        'Musical Instruments', ' Musical  instruments ', 'Photographs.', 'photographs',
        'Paris (France)', 'Paris (Tex.)', 'U.S.', 'Pikes Peak', 'Pikes Peak (Colo.)'
      ]) as v`),
    ).map((row) => row.k);
    expect(keys).toEqual([
      'musical instruments',
      'musical instruments',
      'photographs',
      'photographs',
      'paris (france)',
      'paris (tex.)',
      'u.s',
      'pikes peak',
      'pikes peak (colo.)',
    ]);
  });

  it('stores keys, the record’s first spelling of each, places and types', async () => {
    const [doc] = rowsOf<Record<string, string[]>>(
      await t.db.execute(sql`select facet_subjects, facet_subject_labels, facet_places,
        facet_place_labels, facet_genres, facet_genre_labels, facet_types
        from work_documents where work_id = ${ids['peak-map'] ?? ''}::uuid`),
    );
    expect(doc).toEqual({
      facet_subjects: ['mountains', 'musical instruments'],
      facet_subject_labels: ['Mountains', 'Musical Instruments'],
      facet_places: ['pikes peak (colo.)'],
      facet_place_labels: ['Pikes Peak (Colo.)'],
      facet_genres: ['photographs'],
      facet_genre_labels: ['photographs'],
      facet_types: ['Map'],
    });
  });
});

describe('searchWorks with Facets v2', () => {
  it('lists geographic subjects as places, and only the others as subjects', async () => {
    const { facets } = await search({ q: 'Pikes Peak' });
    expect(counts(facets.place)).toEqual({
      'Pikes Peak (Colo.)': 2,
      'Paris (France)': 1,
      'Paris (Tex.)': 1,
    });
    expect(counts(facets.subject)).toEqual({
      Mountains: 3,
      'Pikes Peak': 1,
      'Musical Instruments': 1,
    });
  });

  it('shows a value in the spelling most of its works use, ties A to Z', async () => {
    const { facets } = await search({});
    // Mountains (2) over mountains (1); photographs (2) over "photographs." (1), keyed with
    // it; "Musical Instruments" and "Musical instruments" tie: A to Z.
    expect(facets.subject.find((v) => v.value.toLowerCase() === 'mountains')).toMatchObject({
      value: 'Mountains',
      count: 3,
    });
    expect(facets.genre).toEqual([{ value: 'photographs', label: 'photographs', count: 3 }]);
    expect(facets.subject.find((v) => v.value.toLowerCase() === 'musical instruments')).toEqual({
      value: 'Musical Instruments',
      label: 'Musical Instruments',
      count: 2,
    });
  });

  it('selects every spelling of a value', async () => {
    expect(await titles({ filters: { subject: ['MOUNTAINS.'] } })).toEqual([
      'Map of the Pikes Peak region',
      "Pike's Peak from Gateway",
      'Summit of Pikes Peak',
    ]);
    expect(await titles({ filters: { genre: ['Photographs'] } })).toHaveLength(3);
    expect(await titles({ filters: { place: ['paris (tex.)'] } })).toEqual([
      'Summit of Pikes Peak',
    ]);
    // A place is no longer a subject.
    expect(await titles({ filters: { subject: ['Pikes Peak (Colo.)'] } })).toEqual([]);
  });

  it('groups resource types, and ORs them', async () => {
    const browse = await search({});
    expect(counts(browse.facets.type)).toEqual({
      Image: 2,
      Map: 1,
      Object: 1,
      Audio: 2,
      Video: 1,
      'Music score': 5,
    });
    const av = await search({ filters: { type: ['Audio', 'Video'] } });
    expect(av.total).toBe(3);
    expect(av.hits.map((hit) => hit.title).sort()).toEqual([
      'Brass band',
      'Climbing film',
      'Folk song recording',
    ]);
    // The Type facet counts as if no type were chosen, so another can be added; the other
    // facets count the audio and video works.
    expect(counts(av.facets.type)).toEqual(counts(browse.facets.type));
    expect(counts(av.facets.subject)).toEqual({
      Music: 2,
      'Folk (Music)': 1,
      'Bands (Music)': 1,
      Mountaineering: 1,
    });
  });

  it('counts the Type facet over the keyword matches of a query, transcripts included', async () => {
    const result = await search({ q: 'summit', filters: { type: ['Image'] } });
    expect(result.hits.map((hit) => hit.title)).toEqual(['Summit of Pikes Peak']);
    expect(counts(result.facets.type)).toEqual({ Image: 1, Video: 1 });
    // Other filters still narrow it.
    const placed = await search({ q: 'summit', filters: { type: ['Image'], place: ['Colorado'] } });
    expect(placed.total).toBe(0);
    expect(counts(placed.facets.type)).toEqual({ Video: 1 });
  });

  it('counts places and types ahead of time for browsing, with their spellings', async () => {
    const live = await search({ limit: 1 });
    await refreshBrowseFacets(t.db);
    const stored = await search({ limit: 1 });
    expect(stored).toEqual(live);
    const [row] = rowsOf<{ value: string; label: string }>(
      await t.db.execute(sql`select value, label from browse_facet_counts
        where scope = '' and facet = 'subject' and value = 'mountains'`),
    );
    expect(row).toEqual({ value: 'mountains', label: 'Mountains' });
  });
});

describe('facetValues', () => {
  it('lists every value of a facet over the keyword matches, most frequent first', async () => {
    const result = await facetValues(t.db, { facet: 'subject', q: 'music' });
    expect(result.total).toBe(10);
    expect(result.values.slice(0, 3)).toEqual([
      { value: 'Music', label: 'Music', count: 8 },
      { value: 'Folk (Music)', label: 'Folk (Music)', count: 2 },
      { value: 'Musical Instruments', label: 'Musical Instruments', count: 2 },
    ]);
    expect(result.next).toBeNull();
  });

  it('filters by the beginnings of words, in order, ignoring case and punctuation', async () => {
    const values = async (prefix: string) =>
      (await facetValues(t.db, { facet: 'subject', q: 'music', prefix })).values.map(
        (v) => v.value,
      );
    expect(await values('folk')).toEqual(['Folk (Music)']);
    const music = ['Music', 'Folk (Music)', 'Musical Instruments', 'Bands (Music)'];
    expect(await values('Mu')).toEqual(music);
    expect(await values('folk mu')).toEqual(['Folk (Music)']);
    expect(await values('(music)')).toEqual(music);
    expect(await values('usic')).toEqual([]);
    expect(await values('%')).toHaveLength(10);
  });

  it('sorts A to Z and pages', async () => {
    const first = await facetValues(t.db, { facet: 'subject', sort: 'alpha', limit: 4 });
    expect(first.values.map((v) => v.value)).toEqual([
      'Bands (Music)',
      'Composer 1',
      'Composer 2',
      'Composer 3',
    ]);
    expect(first.next).toBe(4);
    const rest = await facetValues(t.db, { facet: 'subject', sort: 'alpha', offset: 4, limit: 50 });
    expect(rest.values.map((v) => v.value)).toEqual([
      'Composer 4',
      'Composer 5',
      'Folk (Music)',
      'Mountaineering',
      'Mountains',
      'Music',
      'Musical Instruments',
      'Pikes Peak',
    ]);
    expect(rest.next).toBeNull();
    expect(rest.total).toBe(12);
  });

  it('narrows by the search’s filters and query, transcripts included', async () => {
    const places = await facetValues(t.db, { facet: 'place', q: 'summit' });
    expect(counts(places.values)).toEqual({ 'Paris (Tex.)': 1, Colorado: 1 });
    const typed = await facetValues(t.db, {
      facet: 'subject',
      filters: { type: ['Audio'] },
    });
    expect(counts(typed.values)).toEqual({ Music: 2, 'Folk (Music)': 1, 'Bands (Music)': 1 });
  });

  it('refuses a facet without a value list', async () => {
    await expect(facetValues(t.db, { facet: 'collection' as never })).rejects.toThrow(
      /no value list/,
    );
  });
});

describe('image and transcript search filters (migration 0023)', () => {
  it('compare places and subjects by key, and OR the types', async () => {
    const [row] = rowsOf<{ c: string }>(
      await t.db.execute(
        sql`select image_search_filter_conditions(${JSON.stringify({
          place: ['Pikes Peak (Colo.)'],
          subject: ['Mountains.'],
          type: ['Audio', 'Video'],
          language: ['eng'],
        })}::jsonb) as c`,
      ),
    );
    expect(row?.c).toBe(
      ` AND d.facet_subjects @> '{mountains}'::text[]` +
        ` AND d.facet_places @> '{"pikes peak (colo.)"}'::text[]` +
        ` AND d.facet_languages @> '{eng}'::text[]` +
        ` AND d.facet_types && '{Audio,Video}'::text[]`,
    );
  });
});
