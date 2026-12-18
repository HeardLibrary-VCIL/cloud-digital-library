// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { PublicWork } from '../src/api/client.js';
import {
  accessedLine,
  apa,
  bibtex,
  chicago,
  citation,
  mla,
  plainCitation,
  ris,
  type CitationSource,
} from '../src/pages/work/citations.js';
import { FIXTURES } from './fake-api.js';

/** Golden citations: the Oz record as Cdl-demo has it, a photochrom and a poster. */

const OZ: PublicWork = {
  ...(FIXTURES.workBook as PublicWork),
  id: '01a12249-05fb-75d9-8b99-56073a963587',
  accessionNumber: 'RBK-0001',
  title: 'The wonderful Wizard of Oz',
  mods: {
    name: [
      { role: ['aut'], type: 'personal', namePart: 'Baum, L. Frank (Lyman Frank), 1856-1919' },
      { role: ['ill'], type: 'personal', namePart: 'Denslow, W. W. (William Wallace), 1856-1915' },
    ],
    genre: [{ value: 'Fantasy fiction', authority: 'lcgft' }],
    abstract: ['First edition of the first fantasy by an American author.'],
    language: ['eng'],
    titleInfo: [{ title: 'The wonderful Wizard of Oz' }],
    originInfo: {
      place: ['Chicago', 'New York'],
      publisher: ['Geo. M. Hill Co.'],
      dateIssued: '1900',
    },
    typeOfResource: ['text'],
  },
};

const POSTER: PublicWork = {
  ...(FIXTURES.workImage as PublicWork),
  title: 'Yellowstone National Park, Ranger Naturalist Service',
  mods: {
    name: [{ role: ['dsn'], type: 'personal', namePart: 'Powell, C. Don (Chester)' }],
    titleInfo: [{ title: 'Yellowstone National Park, Ranger Naturalist Service' }],
    originInfo: {
      dateCreated: '1938~',
      publisher: ['National Park Service'],
      place: ['Washington, D.C.'],
    },
    typeOfResource: ['still image'],
  },
};

const source = (work: PublicWork): CitationSource => ({
  work,
  url: `https://library.example.org/works/${work.id}`,
  siteName: 'Cloud Digital Library',
  accessed: new Date('2026-10-10T12:00:00Z'),
});

const URL_OZ = 'https://library.example.org/works/01a12249-05fb-75d9-8b99-56073a963587';
const URL_PHOTO = `https://library.example.org/works/${FIXTURES.workImage.id}`;

describe('citations', () => {
  it('cites a book with an illustrator', () => {
    const oz = source(OZ);
    expect(apa(oz)).toEqual([
      { text: 'Baum, L. F. (1900). ' },
      { text: 'The wonderful Wizard of Oz', italic: true },
      { text: ` (W. W. Denslow, Illus.). Geo. M. Hill Co. Cloud Digital Library. ${URL_OZ}` },
    ]);
    expect(plainCitation(mla(oz))).toBe(
      `Baum, L. Frank. The wonderful Wizard of Oz. Illustrated by W. W. Denslow, Geo. M. Hill Co., 1900. Cloud Digital Library, ${URL_OZ}. Accessed 10 Oct. 2026.`,
    );
    expect(plainCitation(chicago(oz))).toBe(
      `Baum, L. Frank. The wonderful Wizard of Oz. Illustrated by W. W. Denslow. Chicago: Geo. M. Hill Co., 1900. Cloud Digital Library. ${URL_OZ}.`,
    );
    expect(bibtex(oz)).toBe(
      [
        '@book{baum1900wonderful,',
        '  author = {Baum, L. Frank},',
        '  title = {{The wonderful Wizard of Oz}},',
        '  year = {1900},',
        '  publisher = {Geo. M. Hill Co.},',
        '  address = {Chicago},',
        '  note = {Illustrated by W. W. Denslow},',
        '  howpublished = {Cloud Digital Library},',
        `  url = {${URL_OZ}},`,
        '  urldate = {2026-10-10}',
        '}',
      ].join('\n'),
    );
    expect(ris(oz)).toBe(
      [
        'TY  - BOOK',
        'AU  - Baum, L. Frank',
        'A2  - Denslow, W. W.',
        'TI  - The wonderful Wizard of Oz',
        'PY  - 1900',
        'PB  - Geo. M. Hill Co.',
        'CY  - Chicago',
        'AB  - First edition of the first fantasy by an American author.',
        'DB  - Cloud Digital Library',
        `UR  - ${URL_OZ}`,
        'Y2  - 2026-10-10',
        'ER  -',
        '',
      ].join('\r\n'),
    );
  });

  it('cites a photograph by a company, leaving out the publisher that is also the author', () => {
    const photo = source(FIXTURES.workImage as PublicWork);
    expect(plainCitation(apa(photo))).toBe(
      `Detroit Photographic Co. (1900). Boulder, Colorado [Image]. Cloud Digital Library. ${URL_PHOTO}`,
    );
    expect(plainCitation(mla(photo))).toBe(
      `Detroit Photographic Co. Boulder, Colorado. 1900. Cloud Digital Library, ${URL_PHOTO}. Accessed 10 Oct. 2026.`,
    );
    expect(bibtex(photo)).toMatch(
      /^@misc\{detroit1900boulder,\n {2}author = \{Detroit Photographic Co\.\},/,
    );
    expect(ris(photo)).toMatch(/^TY {2}- ART\r\nAU {2}- Detroit Photographic Co\.\r\n/);
  });

  it('marks an approximate date', () => {
    const poster = source(POSTER);
    expect(plainCitation(apa(poster))).toBe(
      `Powell, C. D. (ca. 1938). Yellowstone National Park, Ranger Naturalist Service [Image]. National Park Service. Cloud Digital Library. ${URL_PHOTO}`,
    );
    expect(plainCitation(mla(poster))).toContain('National Park Service, circa 1938.');
    expect(plainCitation(chicago(poster))).toContain(
      'Washington, D.C.: National Park Service, ca. 1938.',
    );
    expect(bibtex(poster)).toContain('  year = {1938},');
  });

  it('cites a work without a creator or a date by its title', () => {
    const work = source({
      ...OZ,
      mods: { titleInfo: [{ title: 'Untitled map' }], typeOfResource: ['cartographic'] },
    });
    expect(plainCitation(apa(work))).toBe(
      `Untitled map [Map]. (n.d.). Cloud Digital Library. ${URL_OZ}`,
    );
    expect(plainCitation(chicago(work))).toBe(
      `Untitled map. n.d. Cloud Digital Library. ${URL_OZ}.`,
    );
    expect(bibtex(work)).toMatch(/^@misc\{cdluntitled,/);
  });

  it('lists several authors as each style does', () => {
    const work = source({
      ...OZ,
      mods: {
        ...OZ.mods,
        name: [
          { role: ['aut'], type: 'personal', namePart: 'Baum, L. Frank' },
          { role: ['aut'], type: 'personal', namePart: 'Denslow, W. W.' },
        ],
      },
    });
    expect(plainCitation(apa(work))).toMatch(/^Baum, L\. F\., & Denslow, W\. W\. \(1900\)\. /);
    expect(plainCitation(mla(work))).toMatch(/^Baum, L\. Frank, and W\. W\. Denslow\. /);
    expect(plainCitation(chicago(work))).toMatch(/^Baum, L\. Frank and W\. W\. Denslow\. /);
    expect(bibtex(work)).toContain('  author = {Baum, L. Frank and Denslow, W. W.},');
  });

  it('escapes LaTeX specials in BibTeX', () => {
    expect(bibtex(source(FIXTURES.workBook as PublicWork))).toContain(
      '  publisher = {Grosset \\& Dunlap},',
    );
  });

  it('builds the BibTeX tab and the accessed line', () => {
    expect(plainCitation(citation('bibtex', source(OZ)))).toBe(bibtex(source(OZ)));
    expect(accessedLine(new Date('2026-10-10T12:00:00Z'))).toBe('Accessed October 10, 2026.');
  });
});
