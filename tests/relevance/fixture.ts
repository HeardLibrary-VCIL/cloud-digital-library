import type { ModsRecord } from '@cdl/domain';

/**
 * The relevance kit's corpus (S0): about 80 public works modelled on the demo records CU's staff
 * searched on 2026-11-20 (the internal search-quality report, §2.1 and §4.2). Each record keeps where the
 * searched words sit on demo: which field, which spelling ("Pikes Peak", "Pike's Peak", "Pikes
 * Peak (Colo.)"), which subject kind. The Library of Congress photochrom PHC-0002 is the seed
 * record of `demo/seed/sheet.csv`; the Smithsonian and Met load-test records are shortened from
 * their open-access shape ("Place: …" in the abstract, museum object types as genres); the CU
 * photographs (Lavender collection, mountain peaks) are written for the kit, with the subjects
 * their demo records carry, because CU's exports are not in the repository (demo/README.md).
 *
 * `image` places a work's one image in the fake embedding space of `concepts.ts`: its cosine
 * similarity to each concept (the rest of the vector is the work's own). `said` gives a video
 * its transcript windows, with each window's similarity to the transcript concepts.
 */

export type ImageConcept =
  | 'mountain'
  | 'wilson'
  | 'music'
  | 'cat'
  | 'orange'
  | 'fish'
  | 'weapon'
  | 'portrait'
  | 'specimen'
  | 'document';

export type SpeechConcept = 'fire';

export interface FixtureWindow {
  readonly text: string;
  readonly concepts?: Partial<Record<SpeechConcept, number>>;
}

export interface FixtureWork {
  readonly accession: string;
  readonly mods: ModsRecord;
  readonly image?: Partial<Record<ImageConcept, number>>;
  /** A video with these transcript windows (60 s each). */
  readonly said?: readonly FixtureWindow[];
}

const PIKES = 'Pikes Peak, El Paso County, Colorado, United States';

/** A Smithsonian natural-history specimen as the load test mapped it (`SI-NMNH-…`). */
function specimen(accession: string, title: string, genre: string, place: string): FixtureWork {
  return {
    accession,
    mods: {
      titleInfo: [{ title }],
      typeOfResource: ['three dimensional object'],
      genre: [{ value: genre }],
      abstract: [`Specimen. Place: ${place}.`],
      subject: [{ kind: 'topic', value: genre === 'Minerals' ? 'Mineralogy' : 'Animals' }],
    },
    image: { specimen: 0.6 },
  };
}

/** A CU mountain photograph (Lavender collection style): subjects as its demo record has them. */
function peakPhoto(
  accession: string,
  title: string,
  extra: { subjects?: readonly string[]; places?: readonly string[]; mountain?: number } = {},
  wilson = 0,
): FixtureWork {
  return {
    accession,
    mods: {
      titleInfo: [{ title }],
      name: [{ type: 'personal', namePart: 'Lavender, Dwight G.', role: ['pht'] }],
      typeOfResource: ['still image'],
      genre: [{ value: 'black-and-white photographs' }],
      originInfo: { dateCreated: '1929' },
      subject: [
        ...(extra.places ?? []).map((value) => ({ kind: 'geographic' as const, value })),
        { kind: 'topic', value: 'Mountains--Colorado' },
        { kind: 'topic', value: 'Mountaineering' },
        ...(extra.subjects ?? []).map((value) => ({ kind: 'topic' as const, value })),
      ],
    },
    image: { mountain: extra.mountain ?? 0.4, ...(wilson > 0 ? { wilson } : {}) },
  };
}

/** A National Museum of African American History and Culture object (load test). */
function nmaahc(
  accession: string,
  title: string,
  subjects: readonly string[],
  image: FixtureWork['image'],
  type: NonNullable<ModsRecord['typeOfResource']>[number] = 'three dimensional object',
): FixtureWork {
  return {
    accession,
    mods: {
      titleInfo: [{ title }],
      typeOfResource: [type],
      subject: subjects.map((value) => ({ kind: 'topic' as const, value })),
    },
    ...(image !== undefined ? { image } : {}),
  };
}

const sound = (
  accession: string,
  title: string,
  abstract: string,
  subjects: readonly string[] = [],
): FixtureWork => ({
  accession,
  mods: {
    titleInfo: [{ title }],
    typeOfResource: ['sound recording-nonmusical'],
    abstract: [abstract],
    subject: subjects.map((value) => ({ kind: 'topic' as const, value })),
  },
});

const WILSON_VIEWS = [
  'from Navajo Basin',
  'from the north',
  'north face',
  'from Silver Pick Basin',
  'and the Rock of Ages saddle',
  'from Elk Creek',
  'from the Dolores road',
  'in winter',
  'west ridge',
  'from Bilk Basin',
  'east face',
  'from Lizard Head Pass',
  'at sunrise',
  'from Woods Lake',
  'and its glacier',
] as const;

/** The 19 works that mention Wilson Peak: 15 catalogued with it as a place, 4 in the title only. */
const WILSON: FixtureWork[] = [
  ...WILSON_VIEWS.map((view, i) =>
    peakPhoto(
      `LAV-W${String(i + 1).padStart(2, '0')}`,
      `Wilson Peak ${view}`,
      {
        places: ['Wilson Peak', ...(i < 13 ? ['Shandoka (Ute)'] : [])],
        mountain: 0.42 + (i % 4) * 0.02,
      },
      0.4,
    ),
  ),
  peakPhoto('LAV-W16', 'Wilson Peak and Gladstone Peak', { mountain: 0.44 }, 0.35),
  peakPhoto('LAV-W17', 'Climbers below Wilson Peak', { mountain: 0.4 }, 0.35),
  peakPhoto('LAV-W18', 'Camp at the foot of Wilson Peak', { mountain: 0.38 }, 0.3),
  peakPhoto('LAV-W19', 'Wilson Peak across the meadow', { mountain: 0.4 }, 0.3),
];

/** Other peaks that look like any peak to the image model: the lookalikes of §2.2. */
const OTHER_PEAKS: FixtureWork[] = [
  peakPhoto('LAV-P01', 'Mount Sneffels from Blue Lakes', {
    places: ['Mount Sneffels'],
    mountain: 0.5,
  }),
  peakPhoto('LAV-P02', 'Summit of Mount Sneffels', { places: ['Mount Sneffels'], mountain: 0.48 }),
  peakPhoto('LAV-P03', 'Lizard Head', { mountain: 0.46 }),
  peakPhoto('LAV-P04', 'El Diente Peak', { mountain: 0.45 }),
  peakPhoto('LAV-P05', 'Gladstone Peak', { mountain: 0.44 }),
  peakPhoto('LAV-P06', 'Mount Wilson from the south', { mountain: 0.43 }, 0.2),
  peakPhoto('LAV-P07', 'Dallas Peak', { mountain: 0.41 }),
  peakPhoto('LAV-P08', 'Teakettle Mountain', { mountain: 0.39 }),
  peakPhoto('LAV-P09', 'Needle Peak, San Juans', { mountain: 0.37 }),
  peakPhoto('LAV-P10', 'Kit Carson Peak', { mountain: 0.35 }),
  peakPhoto('LAV-P11', 'Capitol Peak', { mountain: 0.33 }),
  peakPhoto('LAV-P12', 'Snowmass Mountain', { mountain: 0.31 }),
  peakPhoto('LAV-P13', 'Summit ridge of Mount Eolus', { mountain: 0.3 }),
  {
    accession: 'PHC-0010',
    mods: {
      titleInfo: [{ title: 'Mount of the Holy Cross' }],
      name: [{ type: 'corporate', namePart: 'Detroit Photographic Co.', role: ['pht'] }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Photochrom prints' }],
      subject: [
        { kind: 'topic', value: 'Mountains' },
        { kind: 'geographic', value: 'Mount of the Holy Cross (Colo.)' },
      ],
    },
    image: { mountain: 0.47 },
  },
];

/** The 12 works that mention Pike's Peak (§2.1), each spelled as on demo. */
const PIKES_PEAK: FixtureWork[] = [
  {
    // A load-test Smithsonian record: genre is the museum's object type, the peak a topic.
    accession: 'SI-SAAM-2004-29-46',
    mods: {
      titleInfo: [{ nonSort: 'The', title: "Summit of Pike's Peak" }],
      name: [{ type: 'personal', namePart: 'Jackson, William H.', role: ['pht'] }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Photography-Photoprint' }],
      originInfo: { dateCreated: '1901' },
      subject: [{ kind: 'topic', value: 'Pikes Peak' }],
    },
    image: { mountain: 0.42 },
  },
  {
    // demo/seed/sheet.csv, PHC-0002.
    accession: 'PHC-0002',
    mods: {
      titleInfo: [{ title: "Pike's Peak from Gateway, Colorado" }],
      name: [{ type: 'corporate', namePart: 'Detroit Photographic Co.', role: ['pht'] }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Photochrom prints', authority: 'gmgpc' }],
      originInfo: {
        dateCreated: '1898/1905',
        place: ['Detroit, Mich.'],
        publisher: ['Detroit Photographic Co.'],
      },
      physicalDescription: { extent: ['1 photomechanical print on mount : photochrom, color'] },
      subject: [
        { kind: 'topic', value: 'Mountains', authority: 'lctgm' },
        { kind: 'geographic', value: 'Pikes Peak (Colo.)', authority: 'naf' },
        { kind: 'geographic', value: 'Garden of the Gods (Colo.)', authority: 'naf' },
      ],
      relatedItem: [{ type: 'host', title: 'Photochrom Print Collection (Library of Congress)' }],
      identifier: [
        { type: 'lccn', value: '2008676347' },
        { type: 'local', value: 'LC-DIG-ppmsca-17847' },
      ],
    },
    image: { mountain: 0.5 },
  },
  specimen('SI-NMNH-M01', 'Topaz', 'Minerals', PIKES),
  specimen('SI-NMNH-M02', 'Microcline', 'Minerals', PIKES),
  specimen('SI-NMNH-M03', 'Quartz', 'Minerals', PIKES),
  specimen('SI-NMNH-M04', 'Smoky quartz', 'Minerals', PIKES),
  specimen('SI-NMNH-M05', 'Zircon', 'Minerals', PIKES),
  specimen('SI-NMNH-M06', 'Astrophyllite', 'Minerals', PIKES),
  specimen('SI-NMNH-B01', 'Leucosticte australis (brown-capped rosy-finch)', 'Birds', PIKES),
  specimen('SI-NMNH-B02', 'Lagopus leucura (white-tailed ptarmigan)', 'Birds', PIKES),
  // Two written with the apostrophe: `"Pikes Peak"` missed them (§2.5).
  specimen(
    'SI-NMNH-Z01',
    'Cynomys ludovicianus (black-tailed prairie dog)',
    'Mammals',
    "Pike's Peak, Colorado, United States",
  ),
  specimen(
    'SI-NMNH-Z02',
    'Cynomys gunnisoni (Gunnison’s prairie dog)',
    'Mammals',
    "Pike's Peak, Colorado, United States",
  ),
];

/** Pike the fish, the weapon and the name (§2.5): what `Pike's` alone also finds. */
const PIKES_ELSEWHERE: FixtureWork[] = [
  specimen(
    'SI-NMNH-F01',
    'Esox lucius (northern pike)',
    'Fishes',
    'Lake Erie, Ohio, United States',
  ),
  specimen(
    'SI-NMNH-F02',
    'Esox masquinongy (muskellunge pike)',
    'Fishes',
    'Lake of the Woods, Minnesota, United States',
  ),
  {
    accession: 'MET-AA-01',
    mods: {
      titleInfo: [{ title: 'Pike' }],
      typeOfResource: ['three dimensional object'],
      genre: [{ value: 'Shafted Weapons' }],
      abstract: ['Place: Germany. Steel, wood.'],
    },
    image: { weapon: 0.6 },
  },
  {
    accession: 'MET-AA-02',
    mods: {
      titleInfo: [{ title: 'Pike of the Guard' }],
      typeOfResource: ['three dimensional object'],
      genre: [{ value: 'Shafted Weapons' }],
      abstract: ['Place: Italy. Steel, wood, textile.'],
    },
    image: { weapon: 0.58 },
  },
  {
    accession: 'MET-AA-03',
    mods: {
      titleInfo: [{ title: 'Pikemen at the gate' }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Prints' }],
    },
    image: { weapon: 0.4, portrait: 0.2 },
  },
  {
    accession: 'SI-SAAM-1983-90-11',
    mods: {
      titleInfo: [{ title: 'Natalie in a fur coat' }],
      name: [{ type: 'personal', namePart: 'Barney, Alice Pike, 1857-1931', role: ['art'] }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Painting' }],
    },
    image: { portrait: 0.6 },
  },
  {
    accession: 'SI-SAAM-1983-90-12',
    mods: {
      titleInfo: [{ title: 'Self-portrait with palette' }],
      name: [{ type: 'personal', namePart: 'Barney, Alice Pike, 1857-1931', role: ['art'] }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Painting' }],
    },
    image: { portrait: 0.58 },
  },
];

/**
 * Folk: seven NMAAHC objects with the subject Folk (Music), two recordings about folk songs,
 * and four that say "folk" otherwise (Martin Folkes stems to `folk`, §2.5).
 */
const FOLK: FixtureWork[] = [
  nmaahc('SI-NMAAHC-F01', 'Banjo', ['Folk (Music)', 'Music', 'Musical instruments'], {
    music: 0.5,
  }),
  nmaahc('SI-NMAAHC-F02', 'Five-string banjo', ['Folk (Music)', 'Musical instruments'], {
    music: 0.48,
  }),
  nmaahc('SI-NMAAHC-F03', 'Handbill for a Saturday night concert', ['Folk (Music)', 'Concerts'], {
    document: 0.5,
  }),
  nmaahc('SI-NMAAHC-F04', 'Portrait of Lead Belly', ['Folk (Music)', 'Musicians', 'Portraits'], {
    portrait: 0.4,
    music: 0.3,
  }),
  nmaahc('SI-NMAAHC-F05', 'Songs of the people', ['Folk (Music)'], { document: 0.4 }, 'text'),
  nmaahc('SI-NMAAHC-F06', 'Record album cover', ['Folk (Music)', 'Album covers'], { music: 0.35 }),
  nmaahc(
    'SI-NMAAHC-F07',
    'Fiddler at the crossroads',
    ['Folk (Music)', 'Violinists'],
    { music: 0.42 },
    'still image',
  ),
  sound('CWA-F08', 'Pete Seeger and the revival', 'A talk on folk music and protest songs.'),
  sound(
    'CWA-F09',
    'Ballads and folk songs of the Rockies',
    'Traditional music and stories of the mining camps.',
  ),
  {
    accession: 'SI-NPG-F10',
    mods: {
      titleInfo: [{ title: 'Portrait of Martin Folkes' }],
      name: [{ type: 'personal', namePart: 'Folkes, Martin, 1690-1754' }],
      typeOfResource: ['still image'],
      abstract: ['An antiquary and a patron of music.'],
    },
    image: { portrait: 0.55 },
  },
  {
    accession: 'MET-F11',
    mods: {
      titleInfo: [{ title: 'Weathervane with a musician' }],
      typeOfResource: ['three dimensional object'],
      genre: [{ value: 'Folk art' }],
    },
    image: { music: 0.25 },
  },
  {
    accession: 'MET-F12',
    mods: {
      titleInfo: [{ title: 'Folktale illustration: the fox and the crow' }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Prints' }],
    },
    image: { portrait: 0.2 },
  },
  {
    accession: 'MET-F13',
    mods: {
      titleInfo: [{ title: 'Folk dance at the county fair' }],
      typeOfResource: ['still image'],
      abstract: ['Couples dance to live music.'],
    },
    image: { music: 0.38 },
  },
];

/** Music in general: what "folk" pulled up on demo by image (§2.2). */
const MUSIC: FixtureWork[] = [
  nmaahc(
    'SI-NMAAHC-M01',
    'Jazz band at the ballroom',
    ['Jazz (Music)', 'Musicians'],
    { music: 0.55 },
    'still image',
  ),
  nmaahc('SI-NMAAHC-M02', 'Trumpet', ['Jazz (Music)', 'Musical Instruments'], { music: 0.52 }),
  nmaahc(
    'SI-NMAAHC-M03',
    'Hip-hop dancers',
    ['Hip-hop (Music)', 'Dancers'],
    { music: 0.45 },
    'still image',
  ),
  nmaahc('SI-NMAAHC-M04', 'Upright piano', ['Musical Instruments'], { music: 0.5 }),
  nmaahc(
    'SI-NMAAHC-M05',
    'Sheet music: a Colorado waltz',
    ['Music'],
    { document: 0.45, music: 0.3 },
    'notated music',
  ),
  nmaahc(
    'SI-NMAAHC-M06',
    'Brass band on parade',
    ['Bands (Music)'],
    { music: 0.47 },
    'still image',
  ),
];

/** Orange Cat (§2.7): two records, one prefix match, cat pictures and the orange test squares. */
const CATS: FixtureWork[] = [
  {
    accession: 'MET-C01',
    mods: {
      titleInfo: [{ title: 'Orange tabby cat' }],
      typeOfResource: ['still image'],
      genre: [{ value: 'Prints' }],
    },
    image: { cat: 0.5, orange: 0.3 },
  },
  {
    accession: 'MET-C02',
    mods: { titleInfo: [{ title: 'Cat on an orange cushion' }], typeOfResource: ['still image'] },
    image: { cat: 0.48, orange: 0.25 },
  },
  {
    accession: 'MET-C03',
    mods: { titleInfo: [{ title: "Orange grower's catalogue" }], typeOfResource: ['text'] },
    image: { document: 0.5, orange: 0.2 },
  },
  {
    accession: 'MET-C04',
    mods: {
      titleInfo: [{ title: 'Costume design for the Cheshire Cat' }],
      typeOfResource: ['still image'],
      subject: [{ kind: 'topic', value: 'Cats' }],
    },
    image: { cat: 0.52 },
  },
  {
    accession: 'MET-C05',
    mods: {
      titleInfo: [{ title: 'Kitten asleep' }],
      typeOfResource: ['still image'],
      subject: [{ kind: 'topic', value: 'Cats' }],
    },
    image: { cat: 0.5 },
  },
  ...['B1', 'B2', 'B3'].map((n): FixtureWork => ({
    // Bulk-verify test works, 16x12 px orange squares, public on demo (§3).
    accession: `BULKV-20261105-${n}`,
    mods: { titleInfo: [{ title: `Bulk verify bulkv-20261105 ${n}` }] },
    image: { orange: 0.7, cat: 0.15 },
  })),
];

/**
 * Three films with machine transcripts (not on demo yet): what is said matches by keyword and by
 * meaning, for the kit's transcript queries.
 */
const FILMS: FixtureWork[] = [
  {
    accession: 'FILM-01',
    mods: { titleInfo: [{ title: 'Climbing in Colorado' }], typeOfResource: ['moving image'] },
    said: [
      { text: 'We left the trailhead before dawn with ropes and ice axes.' },
      { text: 'Next summer we climbed Long’s Peak by the north face.' },
    ],
  },
  {
    accession: 'FILM-02',
    mods: { titleInfo: [{ title: 'Smoke jumpers' }], typeOfResource: ['moving image'] },
    said: [
      {
        text: 'The crew parachutes in to stop a forest fire before it spreads.',
        concepts: { fire: 0.65 },
      },
      { text: 'Every jumper carries a shovel, an axe and water.', concepts: { fire: 0.55 } },
    ],
  },
  {
    accession: 'FILM-03',
    mods: { titleInfo: [{ title: 'Lookout tower' }], typeOfResource: ['moving image'] },
    said: [
      {
        text: 'From the tower the ranger watches the ridges for a plume of smoke.',
        concepts: { fire: 0.56 },
      },
    ],
  },
];

export const FIXTURE: readonly FixtureWork[] = [
  ...PIKES_PEAK,
  ...WILSON,
  ...OTHER_PEAKS,
  ...PIKES_ELSEWHERE,
  ...FOLK,
  ...MUSIC,
  ...CATS,
  ...FILMS,
];

/** Everything a work says, catalogued or spoken, for the judgments of `kit.ts`. */
export function fixtureText(work: FixtureWork): string {
  return [JSON.stringify(work.mods), ...(work.said ?? []).map((w) => w.text)].join(' ');
}
