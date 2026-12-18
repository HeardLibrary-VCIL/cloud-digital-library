# 0054. Facets v2: Place and Type, values grouped by spelling, every value in a "more" dialog

- **Status:** Accepted
- **Date:** 2026-11-23
- **Deciders:** project lead (call 3 of the internal search-quality report, answered (a) at board round 2,
  2026-11-23: "Collection, Type, Date, Place, Subject, Name, Genre (collapsed), Language, with a
  'more' dialog"); core team (storage, grouping, counting, the API and site shape)
- **Slice:** S3 of the search layer (the internal search-quality report of 2026-11-20, §6 and §7)
- **Amends:** [ADR 0046](0046-browse-facets-and-typing-searches.md) (browse counts store each
  value's label), [ADR 0051](0051-query-model-and-analyzer.md) (document version 2) and
  [ADR 0053](0053-whole-words-and-suggestions.md) (places suggested as places, spellings grouped)

## Context

CU's staff (2026-11-20) could not find Pike's Peak in any facet on a Pikes Peak search while
other peaks showed, asked for a place facet ("many of our collections are coverage heavy"),
found the Genre list overwhelming when trying to narrow to audio or video, and could not reach
the subject Folk (Music) on `Folk` or `Music`. The report (§2.7, §2.8) traced it to software:
every MODS subject of any kind was one flat Subject facet; the panel showed the top 30 values by
count with no way past them (on demo, Folk (Music) is #156 of Music's subjects); demo has
10,444 distinct genres; `typeOfResource` is in every record but was not faceted; and
"Musical Instruments" and "Musical instruments" counted as two values. Library systems
(Blacklight, Islandora, ArchivesSpace, LUNA) put a resource-type facet near the top, split
subjects into topic, place and era, show 6-10 values and list the rest A to Z with a filter.

## Decision

1. **Facets, in the board's order:** Collection, **Type**, Date (decades), **Place**, Subject,
   Name, Genre (folded until opened, or a value of it chosen), Language. The public site's
   search panel and collection pages both follow it.
2. **Place** is the subjects of kind `geographic`; **Subject** is every other subject (topic,
   temporal, name). Both are still searched as before (the tsvector is unchanged); a work
   page's Place values now link to `f.place`.
3. **Type** groups `typeOfResource` (`type_group`): Image (still image), Audio (sound
   recording, -musical, -nonmusical), Video (moving image), Text, Map (cartographic), Music
   score (notated music), Object (three dimensional object), Mixed material, Software. Its
   values are **ORed** (`f.type=Audio&f.type=Video`: audio or video; `&&` on the GIN array),
   every other facet's ANDed. Its counts are of the keyword matches without the type filter
   (an OR facet's counts say what choosing a value would add); with a type filter that is one
   more pass over the keyword matches, in the same statement. All its values are shown.
4. **Values grouped by spelling.** A value's key (`facet_key`) is its text with surrounding
   and repeated whitespace and one trailing period removed, case-folded; qualifiers stay
   ("Paris (France)" and "Paris (Tex.)" are two values). Subjects, places, names and genres
   are stored as sorted keys (`facet_subjects`, `facet_places`, `facet_names`, `facet_genres`)
   with the record's first spelling of each at the same position (`facet_*_labels`). A facet
   shows a value in the spelling most of its counted works use (ties A to Z) and passes that
   back as the filter; a filter value is keyed before matching, so any spelling selects it
   (old links keep working). Languages are codes and collections ids, compared as given.
5. **Storage.** `facet_places` and `facet_types`, with GIN indexes, and the four label
   columns, all built by `rebuild_work_document` (migration 0023), which now writes
   `search_version` 2: the migrator's chunked rebuild (ADR 0051) and `npm run search:rebuild`
   rebuild every document; nothing is rebuilt in the migration's transaction. Until a
   document is rebuilt it keeps its old facet values (places among its subjects, no type).
   The image and transcript search functions' filters (`image_search_filter_conditions`) take
   place and type and compare keys too.
6. **Counts stay on the keyword matches** (ADR 0052): records and what is said, never image
   or meaning matches. Browse counts (`browse_facet_counts`, ADR 0046) count Place and Type too
   and store each value's label; the migrator counts them again after the call that rebuilds
   the last stale documents (the rebuild is not announced to the refresher).
7. **Every value: `GET /search/facets/{facet}`** (subject, place, name, genre) over the same
   matches as `GET /search` with the same `q` and filters: by count or A to Z, `prefix` keeping
   values with a word beginning with each word typed, in order ("folk mu" lists Folk (Music)),
   50 a page with `offset`. One statement; without a query it counts every public work live
   (the browse counts keep only each facet's top 100). The site's **"more" dialog** ("More
   subjects…" under the first 6) lists them with a filter box and Most works / A–Z, checking a
   value at once as the panel does.

8. **Suggestions** (ADR 0053, landed just before) read the same columns: a subject, place, name
   or genre is suggested once in any spelling, in its most common one (which is also the filter
   it passes back), and places are a kind of their own (`place`, filtering by `f.place`).

## Alternatives considered

- **Keys only** (store the case-folded value, show it): shows "musical instruments", and a
  chosen value the counts no longer list could only be named by its key.
- **Labels from the records at read time**: re-reading each counted work's MODS for the top
  values; heavier than the label columns, and wrong for stale documents.
- **A global label table** (one spelling per key for the library): another table to keep
  fresh on every write; a value new since its refresh would have no label.
- **All values in the browse counts**: tens of thousands of rows per scope rewritten on every
  refresh, for a dialog opened now and then.
- **Stripping qualifiers to group** (Pikes Peak / Pikes Peak (Colo.)): merges different places
  (Paris (France) / Paris (Tex.)). Such near-duplicates are for CU to fix at the source (the
  report's metadata track, M3).

## Consequences

- On the kit (`FACETS_EXPECTED` in `tests/relevance/kit.ts`): Pikes Peak (Colo.) is in Place
  among the 6 shown for every Pikes Peak search that finds PHC-0002 by keyword (#2; #4 on OR);
  Audio and Video are one click each and both at once give the 5 recordings and films; Folk
  (Music) is first in the dialog on Music with "folk" typed.
- Rebuilding a document costs ~0.50 ms on PGlite (20k synthetic works; ~0.38 ms before), so
  demo's ~500k are ~4 minutes of statements: the deploy's migrator does three, `npm run
search:rebuild -- --stage demo` the rest. Facet filters by key still use the GIN indexes
  (`facet_key` of a parameter is folded to a constant).
- The admin works list's genre facet groups and filters by key too.
- An API before this slice has no place or type facet and no `/search/facets`: the site shows
  the groups it gets and expands a long one in place, as before.
- Not done here: `hierarchicalGeographic` and PBCore coverage as places (metadata track M2),
  the near-duplicate heading report (M3), linking a work page's Type to `f.type`.
