import { sql } from 'drizzle-orm';
import { rowsOf, type Executor } from './client.js';
import type { SearchRequest } from './search.js';

/**
 * A synthetic corpus for the search benchmark (build plan §6.8 "search p95 on 10k synthetic
 * works", slice S6). Rows are generated in SQL (no large payloads over the Data API),
 * deterministically for a given prefix, from small vocabularies with a skewed (roughly
 * Zipf-like) choice, so some words, subjects and names are common and others rare, as in a real
 * catalogue. Not used by any Lambda.
 *
 * Every accession number and collection slug starts with `<prefix>-`, so a run can delete
 * exactly what it created.
 */

const TITLE_WORDS = (
  'view street mountain portrait house river camp mine school church ranch train bridge ' +
  'parade canyon valley lake snow harvest family students library campus hall peak trail ' +
  'creek mill depot hotel theater band football graduation laboratory observatory flood ' +
  'fire meadow orchard quarry reservoir tunnel wagon cabin lodge ditch irrigation sugar ' +
  'beet coal silver gold smelter boarding chautauqua flatirons boulder denver golden ' +
  'longmont nederland estes ward jamestown lyons louisville lafayette eldorado gunbarrel ' +
  'arapahoe pearl mapleton tolland caribou sunshine magnolia fourmile lefthand sunset ' +
  'rocky'
).split(' ');

const SUBJECTS = (
  'Mountains|Mining|Railroads|Universities and colleges|Students|Agriculture|Irrigation|' +
  'Ranching|Floods|Fires|Parades|Bands (Music)|Football|Churches|Schools|Hotels|Libraries|' +
  'Bridges|Tunnels|Reservoirs|Boulder (Colo.)|Denver (Colo.)|Flatirons (Colo.)|' +
  'Rocky Mountains|Estes Park (Colo.)|Nederland (Colo.)|Women|Families|Children|' +
  'Native Americans|Hispanic Americans|Chinese Americans|Labor unions|Strikes and lockouts|' +
  'Coal mines and mining|Silver mines and mining|Gold mines and mining|Sugar beet industry|' +
  'Tourism|Camping|Skiing|Hiking|Wildlife|Elk|Bison|Weather|Snow|Architecture|Main streets|' +
  'Automobiles|Wagons|Horses|Military training|World War, 1914-1918|World War, 1939-1945|' +
  'Chautauquas|Theaters|Observatories|Laboratories|Graduation'
).split('|');

const NAMES = (
  'Rothrock, Joseph B.|McKenna, Jane|Muñoz, José|Chen, Wei|Baker, Ruth|Ortiz, Ana|' +
  'Sternberg, Karl|Hayden, F. V.|Jackson, William Henry|Bird, Isabella L.|Sabin, Florence|' +
  'Macky, Andrew J.|Norlin, George|Hale, Irving|Tyler, Lucy|Bell, Mary|Wong, Lin|' +
  'García, Luis|Nakamura, Kenji|Two Feathers, Martha|Brown, Clara|Walker, Ernest|' +
  'University of Colorado|Colorado and Southern Railway|Boulder Chamber of Commerce|' +
  'Colorado Fuel and Iron Company|Boulder Daily Camera|Colorado Chautauqua Association'
).split('|');

const GENRES = (
  'photographs|glass plate negatives|postcards|letters|maps|lantern slides|scrapbooks|' +
  'diaries|drawings|posters'
).split('|');

const TYPES = [
  'still image',
  'still image',
  'still image',
  'text',
  'cartographic',
  'sound recording',
  'sound recording-nonmusical',
  'moving image',
] as const;

const LANGUAGES = ['eng', 'eng', 'eng', 'eng', 'spa', 'ger', 'chi', 'fre'] as const;

const ABSTRACT_WORDS = (
  'photograph showing looking north south east west toward with group people standing ' +
  'front building during early winter summer spring autumn background foreground visible ' +
  'several buildings horses wagons automobile crowd celebration construction damage after ' +
  'before near along above below road track station faculty members class reunion picnic ' +
  'excursion survey expedition specimen collection donated album caption reads handwritten ' +
  'reverse stamped studio photographer unknown'
).split(' ');

/** A `text[]` literal of the code constants above (never user input). */
const ARRAY = (values: readonly string[]) =>
  sql.raw(`array[${values.map((v) => `'${v.replaceAll("'", "''")}'`).join(', ')}]::text[]`);

/**
 * `pick(list, seed)`: an element of `list` chosen by hashing `seed`, skewed toward the start of
 * the list (index = n * u^2 for a uniform u), so early entries are common and late ones rare.
 */
const pick = (list: readonly string[], seed: ReturnType<typeof sql>) =>
  sql`(${ARRAY(list)})[1 + floor(${list.length} * power((hashtext(${seed}) & 2147483647)::float8 / 2147483648.0, 2))::int]`;

/** A uniform integer in [0, n) from a hashed seed. */
const uniform = (n: number, seed: ReturnType<typeof sql>) =>
  sql`((hashtext(${seed}) & 2147483647) % ${n})`;

export interface SyntheticCorpusOptions {
  /** Lowercase letters, digits and hyphens; starts every accession number and slug. */
  readonly prefix: string;
  readonly count: number;
  /** Works per INSERT statement (each a separate Data API call). */
  readonly chunkSize?: number;
  readonly collections?: number;
}

export interface SyntheticCorpus {
  readonly prefix: string;
  readonly works: number;
  readonly publicWorks: number;
  readonly collectionIds: string[];
}

const PREFIX = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Inserts `count` works (about 85% published and public; the rest private, institution or
 * unpublished), `collections` collections (all but the last published and public), memberships,
 * and builds every work document with `rebuild_work_document`.
 */
export async function seedSyntheticCorpus(
  db: Executor,
  options: SyntheticCorpusOptions,
): Promise<SyntheticCorpus> {
  const { prefix, count } = options;
  if (!PREFIX.test(prefix)) throw new Error(`Invalid prefix ${prefix}`);
  const chunkSize = options.chunkSize ?? 1000;
  const collectionCount = options.collections ?? 10;

  const created = await db.execute(sql`
    insert into collections (slug, title, description, published, visibility, created_by, updated_by)
    select
      ${prefix} || '-c' || n,
      'Synthetic collection ' || n || ' ' || ${pick(SUBJECTS, sql`${prefix} || n || 'ct'`)},
      'Benchmark collection',
      true,
      case when n = ${collectionCount} then 'private' else 'public' end,
      'benchmark', 'benchmark'
    from generate_series(1, ${collectionCount}) as n
    returning id::text as id
  `);
  const collectionIds = rowsOf<{ id: string }>(created).map((row) => row.id);

  for (let from = 1; from <= count; from += chunkSize) {
    const to = Math.min(from + chunkSize - 1, count);
    const seed = (salt: string) => sql`${prefix} || i::text || ${salt}`;
    const year = sql`(1860 + ${uniform(140, seed('y'))})`;
    const span = sql`(case when ${uniform(10, seed('s'))} < 2 then ${uniform(30, seed('sp'))} else 0 end)`;
    const words = (salt: string, n: number) =>
      sql.join(
        Array.from({ length: n }, (_, k) => pick(TITLE_WORDS, seed(`${salt}${k}`))),
        sql`, `,
      );
    const abstractWords = sql.join(
      Array.from({ length: 20 }, (_, k) => pick(ABSTRACT_WORDS, seed(`a${k}`))),
      sql`, `,
    );
    await db.execute(sql`
      insert into works (accession_number, mods, profile_version, published, visibility,
        year_start, year_end, created_by, updated_by)
      select
        ${prefix} || '-' || lpad(i::text, 6, '0'),
        jsonb_build_object(
          'titleInfo', jsonb_build_array(jsonb_build_object('title',
            initcap(concat_ws(' ', ${words('t', 2)})) || ' ' || concat_ws(' ', ${words('u', 2)}) || ' ' || i::text)),
          'name', jsonb_build_array(jsonb_build_object('namePart', ${pick(NAMES, seed('n'))})),
          'subject', (
            -- The "(Colo.)" headings are places; one record in seven spells its first subject in
            -- lowercase, as catalogues do, for the facets' grouping (ADR 0054).
            select jsonb_agg(jsonb_build_object(
              'kind', case when s.value like '%(Colo.)' then 'geographic' else 'topic' end,
              'value', s.value) order by s.n)
            from (
              select 1 as n, case when ${uniform(7, seed('lc'))} = 0 then lower(${pick(SUBJECTS, seed('s1'))})
                else ${pick(SUBJECTS, seed('s1'))} end as value
              union all select 2, ${pick(SUBJECTS, seed('s2'))}
            ) as s
          ),
          'typeOfResource', jsonb_build_array(${pick(TYPES, seed('r'))}),
          'genre', jsonb_build_array(jsonb_build_object('value', ${pick(GENRES, seed('g'))})),
          'language', jsonb_build_array(${pick(LANGUAGES, seed('l'))}),
          'originInfo', jsonb_build_object('dateCreated',
            case when ${span} = 0 then ${year}::text else ${year}::text || '/' || (${year} + ${span})::text end),
          'abstract', jsonb_build_array(concat_ws(' ', ${abstractWords})),
          'identifier', jsonb_build_array(jsonb_build_object('type', 'local', 'value', 'SYN-' || i::text))
        ),
        '0.1.0',
        ${uniform(20, seed('p'))} <> 0,
        case ${uniform(20, seed('v'))} when 0 then 'private' when 1 then 'institution' else 'public' end,
        ${year},
        ${year} + ${span},
        'benchmark', 'benchmark'
      from generate_series(${from}::int, ${to}::int) as i
    `);
    // Each work joins zero, one or two collections.
    await db.execute(sql`
      insert into collection_works (collection_id, work_id, position)
      select c.id, w.id, row_number() over (partition by c.id order by w.id)
      from works as w
      cross join lateral (
        select col.id from collections as col
        where col.slug in (
          ${prefix} || '-c' || (1 + ${uniform(collectionCount, sql`w.accession_number || 'c1'`)}),
          ${prefix} || '-c' || (1 + ${uniform(collectionCount * 2, sql`w.accession_number || 'c2'`)})
        )
      ) as c
      where w.accession_number between ${prefix} || '-' || lpad(${from}::text, 6, '0')
        and ${prefix} || '-' || lpad(${to}::text, 6, '0')
      on conflict do nothing
    `);
    await db.execute(sql`
      select count(rebuild_work_document(w.id)) from works as w
      where w.accession_number between ${prefix} || '-' || lpad(${from}::text, 6, '0')
        and ${prefix} || '-' || lpad(${to}::text, 6, '0')
    `);
  }

  const [stats] = rowsOf<{ works: number | string; public_works: number | string }>(
    await db.execute(sql`
      select count(*) as works, count(*) filter (where d.is_public) as public_works
      from works as w join work_documents as d on d.work_id = w.id
      where w.accession_number like ${prefix} || '-%'
    `),
  );
  return {
    prefix,
    works: Number(stats?.works ?? 0),
    publicWorks: Number(stats?.public_works ?? 0),
    collectionIds,
  };
}

/** Deletes everything `seedSyntheticCorpus` created for `prefix` (documents cascade). */
export async function deleteSyntheticCorpus(db: Executor, prefix: string): Promise<void> {
  if (!PREFIX.test(prefix)) throw new Error(`Invalid prefix ${prefix}`);
  await db.execute(sql`delete from works where accession_number like ${prefix} || '-%'`);
  await db.execute(sql`delete from collections where slug like ${prefix} || '-c%'`);
}

/**
 * The benchmark's query mix: common and rare words, phrases, exclusions, facet and year
 * filters, combinations, browsing, title sort with a query, fragments (`mo`, `rocky mount`: once
 * prefixes searched as you type; whole words since ADR 0053), and the date and recently added
 * sorts.
 */
export function syntheticQueries(collectionIds: readonly string[]): SearchRequest[] {
  const collection = collectionIds[0] ?? '';
  const base = { limit: 20 };
  return [
    { ...base, q: 'mountain' },
    { ...base, q: 'boulder' },
    { ...base, q: 'lefthand' },
    { ...base, q: 'rocky mountains' },
    { ...base, q: '"main streets"' },
    { ...base, q: 'mining or railroads' },
    { ...base, q: 'students -football' },
    { ...base, q: 'photograph north winter' },
    { ...base, q: 'muñoz' },
    { ...base, q: 'SYN-4242' },
    { ...base },
    { ...base, filters: { subject: ['Mountains'] } },
    { ...base, filters: { genre: ['photographs'], language: ['eng'] } },
    { ...base, filters: { year: { from: 1900, to: 1909 } } },
    { ...base, filters: { collection: [collection] } },
    { ...base, q: 'view', filters: { subject: ['Mining'], year: { from: 1880, to: 1920 } } },
    { ...base, q: 'canyon', sort: 'title' },
    { ...base, q: 'street', limit: 100 },
    { ...base, q: 'mo' },
    { ...base, q: 'rocky mount' },
    { ...base, sort: 'date' },
    { ...base, q: 'mountain', sort: '-date' },
    { ...base, sort: 'recent' },
  ];
}

export interface LatencySummary {
  readonly samples: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/** Nearest-rank percentiles of millisecond samples. */
export function summarizeLatencies(samples: readonly number[]): LatencySummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
  return { samples: sorted.length, p50: rank(50), p95: rank(95), max: sorted.at(-1) ?? NaN };
}
