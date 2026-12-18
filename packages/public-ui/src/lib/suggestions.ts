import type { Suggestion } from '../api/client.js';
import { searchHref } from './browse-links.js';

/**
 * Where choosing a suggestion goes (S4, ADR 0053): a subject, place, name, genre or collection filters
 * a new search by it (the facet's exact value, so it finds every work with that heading and no
 * other); a title opens its work, or, when several works share it, searches for it as a phrase.
 */
export function suggestionHref(suggestion: Suggestion): string {
  switch (suggestion.kind) {
    case 'subject':
    case 'place':
    case 'name':
    case 'genre':
    case 'collection':
      return searchHref({ [suggestion.kind]: [suggestion.value] });
    case 'title':
      return suggestion.workId !== null
        ? `/works/${suggestion.workId}`
        : searchHref({}, `"${suggestion.value.replace(/["“”]/g, ' ').trim()}"`);
  }
}

const KINDS: Readonly<Record<Suggestion['kind'], string>> = {
  collection: 'Collection',
  subject: 'Subject',
  place: 'Place',
  name: 'Name',
  genre: 'Genre',
  title: 'Title',
};

/** What a suggestion is, as its option shows it: "Subject · 7 works", "Title". */
export function suggestionDetail(suggestion: Suggestion): string {
  const kind = KINDS[suggestion.kind];
  if (suggestion.kind === 'title' && suggestion.works === 1) return kind;
  const works = `${suggestion.works.toLocaleString('en-US')} ${suggestion.works === 1 ? 'work' : 'works'}`;
  return `${kind} · ${works}`;
}
