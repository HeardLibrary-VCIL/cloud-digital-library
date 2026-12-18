import searchCollection from './fixtures/search-collection.json' with { type: 'json' };
import type { SearchResults } from '../src/api/client.js';
import { FakePublicApi, FIXTURES, json } from './fake-api.js';

/** The WPA posters collection and its works (`search-collection.json`, recorded from Cdl-demo). */
const posters = FIXTURES.collections.items.find(
  (item) => item.slug === 'wpa-national-park-posters',
);
if (posters === undefined) throw new Error('collections.json has no WPA posters collection');
export const POSTERS = posters;
/** Typed: JSON imports widen `sort` to a string. */
export const SEARCH_COLLECTION = searchCollection as SearchResults;

/**
 * A fake API whose `/search` answers a collection-scoped search (`f.collection`) with the
 * recorded posters, and everything else as `FakePublicApi` does.
 */
export function collectionApi(): FakePublicApi {
  const fallback = new FakePublicApi();
  return new FakePublicApi().on('/search', (url) =>
    url.searchParams.has('f.collection')
      ? json(searchCollection)
      : fallback.fetch(new Request(url)),
  );
}

/** The collections list as an API with the optional B1 additions sends it (thumbnails). */
export function collectionsWithThumbnails() {
  return {
    ...FIXTURES.collections,
    items: FIXTURES.collections.items.map((item, index) => ({
      ...item,
      thumbnailFileSetIds: [SEARCH_COLLECTION.items[index]?.representativeFileSetId ?? ''],
    })),
  };
}
