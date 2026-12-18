import { describe, expect, it } from 'vitest';
import { FACET_CHECKS, KIT } from '../tests/relevance/kit.js';
import {
  formatFacetRow,
  formatRow,
  measureFacetOnStage,
  measureOnStage,
  searchPath,
  suggestOnStage,
  suggestPath,
  type Fetch,
} from './search-relevance.js';

const API = 'https://d111111abcdef8.cloudfront.net/api/v1';
const query = (id: string) => {
  const found = KIT.find((q) => q.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};

describe('npm run search:relevance', () => {
  it('asks for the first page as the public site does, then pages by cursor', () => {
    expect(searchPath(query('pikes-mountains-colorado'))).toBe(
      '/search?q=Pike%27s&f.subject=Mountains--Colorado&limit=24&facetLimit=30',
    );
    expect(searchPath(query('pikes-peak'), 'abc')).toBe(
      '/search?q=Pikes+Peak&limit=100&facets=false&cursor=abc',
    );
  });

  it('measures a search with GET requests only, judging the first 24 by their records', async () => {
    const asked: string[] = [];
    const hit = (n: number, keyword: number | null, similarity?: number) => ({
      id: `id-${String(n)}`,
      accessionNumber: `A-${String(n)}`,
      match: {
        keyword,
        moments: [],
        images: similarity !== undefined ? [{ similarity }] : [],
      },
    });
    const fetcher: Fetch = (url) => {
      asked.push(url);
      const body = url.includes('/works/id-')
        ? { mods: { titleInfo: [{ title: url.endsWith('id-1') ? "Pike's Peak" : 'Wilson Peak' }] } }
        : url.includes('cursor=')
          ? { total: 3, items: [hit(3, null, 0.31)], nextCursor: null }
          : { total: 3, items: [hit(1, 1), hit(2, null, 0.45)], nextCursor: 'next' };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    };
    const m = await measureOnStage(fetcher, API, query('pikes-peak'), 600, new Map());
    expect(m).toEqual({
      total: 3,
      keyword: 1,
      other: 2,
      relevantAt10: 1,
      relevantAt24: 1,
      otherAt24: 2,
      cut: false,
      imageOnlySimilarity: [0.31, 0.45],
    });
    expect(asked.every((url) => url.startsWith(`${API}/`))).toBe(true);
    expect(asked.filter((url) => url.includes('/works/'))).toHaveLength(3);
    expect(formatRow(query('pikes-peak'), m)).toContain('today 182 · 5 · 12');
  });

  it('asks GET /suggest what typing suggests, as kind: label', async () => {
    expect(suggestPath('pike’s')).toBe('/suggest?q=pike%E2%80%99s');
    const asked: string[] = [];
    const fetcher: Fetch = (url) => {
      asked.push(url);
      const body = { items: [{ kind: 'subject', label: 'Pikes Peak (Colo.)', value: 'x' }] };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    };
    expect(await suggestOnStage(fetcher, API, 'pikes pe')).toEqual(['subject: Pikes Peak (Colo.)']);
    expect(asked).toEqual([`${API}/suggest?q=pikes+pe`]);
  });

  it('says when a stage does not serve suggestions (before S4)', async () => {
    const fetcher: Fetch = () =>
      Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    expect(await suggestOnStage(fetcher, API, 'folk')).toBeNull();
    const failing: Fetch = () =>
      Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({}) });
    await expect(suggestOnStage(failing, API, 'folk')).rejects.toThrow('400');
  });

  it('reads the facet checks from the panel or the dialog, and says when a stage has none', async () => {
    const check = FACET_CHECKS.find((c) => c.id === 'subject:music-more');
    const panel = FACET_CHECKS.find((c) => c.id === 'place:pikes-peak');
    if (check === undefined || panel === undefined) throw new Error('no check');
    const asked: string[] = [];
    const fetcher: Fetch = (url) => {
      asked.push(url);
      if (url.includes('/search/facets/')) {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
      }
      const body = { total: 12, facets: { place: [{ value: 'Pikes Peak (Colo.)', count: 1 }] } };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    };
    const m = await measureFacetOnStage(fetcher, API, panel);
    expect(m).toEqual({ position: 1, count: 1, total: 12 });
    expect(formatFacetRow(panel, m)).toBe(
      'place:pikes-peak  place Pikes Peak (Colo.) in panel: #1, 1 works (total 12)',
    );
    expect(await measureFacetOnStage(fetcher, API, check)).toBeNull();
    expect(asked).toEqual([
      `${API}/search?q=Pikes+Peak&limit=1&facetLimit=30`,
      `${API}/search/facets/subject?q=Music&prefix=folk`,
    ]);
  });
});
