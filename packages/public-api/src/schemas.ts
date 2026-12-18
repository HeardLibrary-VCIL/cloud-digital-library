import { z } from '@hono/zod-openapi';
import {
  DEFAULT_FACET_VALUES_PAGE,
  FACET_VALUE_SORTS,
  KEYED_FACETS,
  MAX_FACET_VALUES_PAGE,
  MAX_FACET_LIMIT,
  MAX_PAGE_SIZE,
  MAX_SEARCH_PAGE_SIZE,
  MAX_SUGGEST_CHARS,
  MAX_SUGGESTIONS,
  DEFAULT_FACET_LIMIT,
  PUBLIC_COLLECTION_THUMBNAILS,
  SEARCH_SORTS,
  SUGGESTION_KINDS,
  TYPE_GROUPS,
  WORK_BEHAVIORS,
  WORK_TYPES,
} from '@cdl/db';
import { ModsRecordSchema } from '@cdl/domain';
import { PROBLEMS } from './problem.js';

/**
 * Request and response shapes of the Public API; zod validates requests and is the source of
 * `openapi/public.json`. As in the Admin API, the MODS record component is replaced by the
 * profile's own JSON Schema when the document is emitted.
 */

export const ModsRecord = z.lazy(() => ModsRecordSchema).openapi('ModsRecord');

const Uuid = z.uuid().openapi({ example: '0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d' });
const Timestamp = z.iso.datetime().openapi({ example: '2026-10-08T12:00:00.000Z' });

export const WorkType = z.enum(WORK_TYPES).openapi('WorkType');
export const WorkBehavior = z.enum(WORK_BEHAVIORS).openapi('WorkBehavior');
export const SearchSort = z.enum(SEARCH_SORTS).openapi('SearchSort');

export const Problem = z
  .object({
    type: z.string().openapi({ example: 'urn:cdl:problem:not-found' }),
    title: z.string(),
    status: z.int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
    errors: z
      .array(
        z.object({
          in: z.enum(['path', 'query']),
          pointer: z.string().openapi({ example: '/f.year' }),
          message: z.string(),
        }),
      )
      .optional(),
  })
  .openapi('Problem', {
    description: `RFC 9457 problem details. Types: ${Object.keys(PROBLEMS)
      .map((kind) => `urn:cdl:problem:${kind}`)
      .join(', ')}.`,
  });

export const CollectionRef = z
  .object({ id: Uuid, slug: z.string(), title: z.string() })
  .openapi('CollectionRef');

const workFields = {
  id: Uuid,
  accessionNumber: z.string().openapi({ example: 'COU-PH-0001' }),
  title: z.string().nullable(),
  workType: WorkType,
  behavior: WorkBehavior.nullable(),
  yearStart: z.int().nullable(),
  yearEnd: z.int().nullable(),
  representativeFileSetId: Uuid.nullable(),
  collections: z.array(CollectionRef).openapi({
    description: 'The published, public collections the work belongs to.',
  }),
};

export const HighlightRange = z
  .object({ start: z.int().min(0), end: z.int().min(1) })
  .openapi('HighlightRange', {
    description: '`[start, end)` of `text` in UTF-16 code units (JavaScript string indices).',
  });

export const Snippet = z
  .object({
    text: z.string().openapi({
      description:
        'Plain text from the abstracts; starts or ends with `…` where it was cut from a ' +
        'longer one.',
    }),
    highlights: z.array(HighlightRange).openapi({
      description: 'Words the query matched, in order; empty without `q` or a match.',
    }),
  })
  .openapi('Snippet');

export const ImageMatch = z
  .object({
    fileSetId: Uuid.openapi({ description: 'The matching image (IIIF image id).' }),
    similarity: z.number().openapi({
      description: 'Cosine similarity of the image to the query (Nova MME), to three places.',
    }),
    page: z
      .int()
      .min(1)
      .nullable()
      .openapi({
        description:
          "Its page in the work's IIIF manifest (1 is the first canvas): open the work at it " +
          'with `?page=`; null when it is not one of its canvases.',
      }),
  })
  .openapi('ImageMatch');

export const TranscriptMoment = z
  .object({
    fileSetId: Uuid.openapi({ description: 'The video or audio file the moment is in.' }),
    page: z
      .int()
      .min(1)
      .nullable()
      .openapi({
        description:
          "Its canvas in the work's IIIF manifest (1 is the first): open the work at it with " +
          '`?page=`; null when it is not one of its canvases.',
      }),
    startMs: z
      .int()
      .min(0)
      .openapi({
        description:
          'Where to start playing, in milliseconds: the first word of the 8 s that say the most ' +
          'words of the query (for a match by meaning too); without any, the window start, 1 s ' +
          'before it for a match by meaning. Open the work there with `?t=` (seconds).',
      }),
    endMs: z.int().min(0).openapi({ description: "The transcript window's end, in milliseconds." }),
    text: z.string().openapi({
      description:
        'Up to 35 words of the window around the match (machine transcript, Amazon ' +
        'Transcribe); starts or ends with `…` where it was cut.',
    }),
    highlights: z.array(HighlightRange).openapi({
      description: 'Words of `text` the query matched, in order; may be empty for `meaning`.',
    }),
    via: z
      .array(z.enum(['keyword', 'meaning']))
      .min(1)
      .openapi({
        description:
          '`keyword`: a word of the query is said in it; `meaning`: what is said is close to ' +
          'the query (Amazon Nova Multimodal Embeddings). Both when both.',
      }),
  })
  .openapi('TranscriptMoment');

export const SearchMatch = z
  .object({
    keyword: z.int().min(1).nullable().openapi({
      description:
        'Rank among the keyword matches (1 is best); null when the record did not match.',
    }),
    image: z
      .int()
      .min(1)
      .nullable()
      .openapi({
        description:
          'Rank among the image matches; null when none of its images matched. Images are ' +
          'compared with the query by Amazon Nova Multimodal Embeddings; records are not embedded.',
      }),
    imageFileSetId: Uuid.nullable().openapi({
      description: 'The image nearest to the query, when it matched by image (IIIF image id).',
    }),
    images: z.array(ImageMatch).openapi({
      description:
        'Every image of the work that matched, nearest first, at most 12 (`imageCount` counts ' +
        'them all); empty when none did.',
    }),
    imageCount: z.int().min(0).openapi({ description: 'How many of its images matched.' }),
    transcript: z
      .int()
      .min(1)
      .nullable()
      .openapi({
        description:
          'Rank among the works matched by what is said in their video or audio (machine ' +
          'transcripts), by keyword or meaning, the better of the two; null when none did.',
      }),
    moments: z
      .array(TranscriptMoment)
      .max(3)
      .openapi({
        description:
          'The transcript windows that matched best, at most 3 (`momentCount` counts them all); ' +
          'empty when none did.',
      }),
    momentCount: z.int().min(0).openapi({
      description: 'How many of its transcript windows matched.',
    }),
  })
  .openapi('SearchMatch');

export const ContentSearch = z.enum(['on', 'off', 'unavailable']).openapi('ContentSearch', {
  description:
    'Whether the search matched images, and the meaning of what is said in video and audio, as ' +
    'well as keywords: `on`; `off` without `q`, for a query with a phrase or an operator ' +
    '(quotes, AND, OR, NOT, `-`, parentheses: it asks for records that say exactly that), ' +
    'when the query has no words to match or while content matching is switched off; ' +
    '`unavailable` when it could not be done in time, so the results are keyword matches only ' +
    '(of records and transcripts).',
});

export const WorkHit = z
  .object({
    ...workFields,
    creators: z.array(z.string()).openapi({
      description:
        'Names on the record (MODS `name/namePart`), in catalogued order, once each; pass one ' +
        'as `f.name` for its works.',
    }),
    genres: z.array(z.string()).openapi({
      description: 'Genres, in catalogued order, once each; pass one as `f.genre`.',
    }),
    snippet: z.union([Snippet, z.null()]).openapi({
      description:
        'Up to 35 words of the abstracts around the best match (their start without one); ' +
        'null when the record has no abstract.',
    }),
    score: z
      .number()
      .nullable()
      .openapi({
        description:
          'Relevance within its band: the keyword rank (with transcript keyword matches, the ' +
          'reciprocal-rank-fusion score of the record and transcript ranks); in the `similar` ' +
          'band that of the image and meaning ranks. Null without `q`.',
      }),
    band: z
      .enum(['keyword', 'similar'])
      .nullable()
      .openapi({
        description:
          '`keyword`: the record, or what is said in the video or audio, has the words of `q`; ' +
          '`similar`: only its images look like `q`, or what is said in it means `q` (by ' +
          'meaning). Every `keyword` hit comes before the first `similar` one, and only ' +
          '`keyword` hits are counted in `total` and `facets`. Null without `q`.',
      }),
    match: z.union([SearchMatch, z.null()]).openapi({
      description:
        'Why the work matched, when the search matched images or transcripts too; null ' +
        'otherwise.',
    }),
  })
  .openapi('WorkHit');

export const PublicWork = z
  .object({
    ...workFields,
    mods: ModsRecord,
    profileVersion: z.string(),
    updatedAt: Timestamp,
  })
  .openapi('PublicWork');

export const FacetValue = z
  .object({
    value: z.string().openapi({
      description:
        'Pass back as the matching `f.*` parameter. Subjects, places, names and genres are ' +
        'grouped ignoring case, extra whitespace and a trailing period, and shown in the ' +
        'spelling most of their works use; any spelling selects the value.',
    }),
    label: z.string(),
    count: z.int().min(1),
  })
  .openapi('FacetValue');

const facetList = (description: string) =>
  z.array(FacetValue).openapi({
    description: `${description} With \`q\`, counted over the keyword hits only.`,
  });

export const Facets = z
  .object({
    subject: facetList('Subjects other than places (topics, eras, names), most frequent first.'),
    place: facetList('Places (geographic subjects), most frequent first.'),
    name: facetList('Names, most frequent first.'),
    genre: facetList('Genres, most frequent first.'),
    language: facetList(
      'Languages (value: ISO 639-2/B code, label: its English name), most frequent first.',
    ),
    collection: facetList('Collections (value: id, label: title), most frequent first.'),
    type: facetList(
      'Types of resource (Image, Audio, Video, Text, Map, Music score, Object, Mixed material, ' +
        'Software; from MODS typeOfResource), most frequent first. Counted as if no type were ' +
        'chosen, since `f.type` values are ORed: each count is what choosing that type would add.',
    ),
    year: facetList(
      'Decades (value: `1890-1899`) in order; works whose dates span more than a century are ' +
        'not counted here.',
    ),
  })
  .openapi('Facets');

export const SearchResults = z
  .object({
    query: z
      .string()
      .nullable()
      .openapi({
        description:
          'The query as it was read: phrases in straight double quotes, operators in capitals ' +
          '(`"Pike\'s Peak" NOT "Wilson Peak"` for `“Pike’s Peak” - “Wilson Peak”`); show it ' +
          'rather than `q`. Null without `q`.',
      }),
    total: z
      .int()
      .min(0)
      .openapi({
        description:
          'Public works the words of `q` match, in their records or in what is said in them ' +
          '(the `keyword` hits); all public works matching the filters without `q`.',
      }),
    similarTotal: z
      .int()
      .min(0)
      .openapi({
        description:
          'Public works matched only by their images or by the meaning of what is said (the ' +
          '`similar` hits after the keyword ones); not in `total` or `facets`. 0 unless ' +
          '`contentSearch` is `on`.',
      }),
    sort: SearchSort,
    items: z.array(WorkHit),
    facets: Facets,
    nextCursor: z
      .string()
      .nullable()
      .openapi({ description: 'Pass as `cursor` for the next page; `null` on the last page.' }),
    contentSearch: ContentSearch,
  })
  .openapi('SearchResults');

export const PublicCollection = z
  .object({
    id: Uuid,
    slug: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    featured: z.boolean(),
    representativeWorkId: Uuid.nullable(),
    workCount: z.int().min(0).openapi({ description: 'Public works in the collection.' }),
    thumbnailFileSetIds: z
      .array(Uuid)
      .max(PUBLIC_COLLECTION_THUMBNAILS)
      .openapi({
        description:
          `Up to ${PUBLIC_COLLECTION_THUMBNAILS} images for cards, from public works: the ` +
          "representative work's first, then the members' in collection order. Each is an IIIF " +
          'image service id (`/iiif/3/{id}`).',
      }),
    updatedAt: Timestamp,
  })
  .openapi('PublicCollection');

export const PublicCollectionPage = z
  .object({
    items: z.array(PublicCollection),
    nextCursor: z
      .string()
      .nullable()
      .openapi({ description: 'Pass as `cursor` for the next page; `null` on the last page.' }),
  })
  .openapi('PublicCollectionPage');

export const Health = z.object({ status: z.literal('ok') }).openapi('Health');

/** A repeatable query parameter: one value arrives as a string, several as an array. */
function repeated<T extends z.ZodType>(item: T, description: string) {
  return z
    .preprocess((value) => (typeof value === 'string' ? [value] : value), z.array(item).max(10))
    .optional()
    .openapi({ description: `${description} Repeat to require several (AND); at most 10.` });
}

const FacetTerm = z.string().min(1).max(500);

export const TypeGroup = z.enum(TYPE_GROUPS).openapi('TypeGroup');

/** A year (`1898`) or an inclusive range (`1890-1899`); negative years are BCE (`-3650--3641`). */
export const YEAR_RANGE = /^(-?\d{1,4})(?:-(-?\d{1,4}))?$/;

const Cursor = z.string().max(2000).optional().openapi({ description: 'From `nextCursor`.' });

export const SearchQuery = z.object({
  q: z
    .string()
    .max(500)
    .optional()
    .openapi({
      description:
        'Keywords: words (all must match), "a phrase" (straight or curly quotes), `OR` (or ' +
        '`or`), `AND`, `NOT` (or `-word`, `-"a phrase"`) and `( )` groups. Accents, case and ' +
        "possessives are ignored (`Pike's Peak` and `Pikes Peak` are the same) and English " +
        'words are stemmed. Words match whole: `wond` does not find "wonderful" (`GET ' +
        '/suggest` completes what is being typed). Omit to browse.',
      example: 'flatirons "chautauqua park"',
    }),
  'f.subject': repeated(FacetTerm, 'Only works with this subject (any spelling of it).'),
  'f.place': repeated(FacetTerm, 'Only works about this place (a geographic subject).'),
  'f.name': repeated(FacetTerm, 'Only works with this name.'),
  'f.genre': repeated(FacetTerm, 'Only works with this genre.'),
  'f.language': repeated(FacetTerm, 'Only works in this language (ISO 639-2/B code).'),
  'f.collection': repeated(Uuid, 'Only works in this collection (id).'),
  'f.type': z
    .preprocess(
      (value) => (typeof value === 'string' ? [value] : value),
      z.array(TypeGroup).max(10),
    )
    .optional()
    .openapi({
      description:
        'Only works of this type of resource. Repeat for any of several (OR): ' +
        '`f.type=Audio&f.type=Video`.',
    }),
  'f.year': z
    .string()
    .regex(YEAR_RANGE, 'must be a year or a range such as 1890-1899')
    .refine(
      (value) => {
        const [, from, to] = YEAR_RANGE.exec(value) ?? [];
        return to === undefined || Number(from) <= Number(to);
      },
      { message: 'the range must not end before it starts' },
    )
    .optional()
    .openapi({
      description:
        'Only works whose dates overlap this year or range (inclusive), e.g. 1890-1899; ' +
        'negative years are BCE, e.g. -3650--3641.',
      example: '1890-1899',
    }),
  sort: SearchSort.optional().openapi({
    description:
      '`relevance` (best first), `title` (A to Z), `date` (earliest start year first), `-date` ' +
      '(latest end year first; undated works last in both, ties by title) or `recent` (most ' +
      'recently catalogued first). Default: `relevance` with `q`, `title` without.',
  }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_PAGE_SIZE)
    .default(20)
    .openapi({ description: `Page size, 1-${MAX_SEARCH_PAGE_SIZE}.` }),
  facetLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_FACET_LIMIT)
    .default(DEFAULT_FACET_LIMIT)
    .openapi({ description: `Values per term facet, 1-${MAX_FACET_LIMIT}.` }),
  facets: z
    .enum(['true', 'false'])
    .optional()
    .openapi({
      description:
        '`false`: count only `total`, every facet empty: faster for a broad query and for ' +
        'later pages, which do not show them. Default `true`.',
    }),
  cursor: Cursor,
});

export const SuggestionKind = z.enum(SUGGESTION_KINDS).openapi('SuggestionKind');

export const Suggestion = z
  .object({
    kind: SuggestionKind,
    label: z.string().openapi({ description: 'The heading as shown.' }),
    value: z.string().openapi({
      description:
        'For a subject, place, name or genre, pass back as `f.subject`, `f.place`, `f.name` or ' +
        '`f.genre`; for a collection (its id), as `f.collection`; for a title, the title.',
    }),
    works: z.int().min(1).openapi({ description: 'Public works with this heading.' }),
    workId: Uuid.nullable().openapi({
      description: 'For a title held by one public work, that work; otherwise null.',
    }),
  })
  .openapi('Suggestion');

export const Suggestions = z
  .object({ items: z.array(Suggestion).max(MAX_SUGGESTIONS) })
  .openapi('Suggestions');

export const SuggestQuery = z.object({
  q: z
    .string()
    .max(500)
    .openapi({
      description:
        `What has been typed so far (its first ${String(MAX_SUGGEST_CHARS)} characters are ` +
        'read): each word matches the start of a word of the heading, in any order. Fewer ' +
        'than two letters or digits suggest nothing.',
      example: 'little jack r',
    }),
});

export const FacetParam = z.object({
  facet: z.enum(KEYED_FACETS).openapi({
    param: { name: 'facet', in: 'path' },
    description: 'The facet whose values to list.',
    example: 'subject',
  }),
});

export const FacetValuesQuery = SearchQuery.pick({
  q: true,
  'f.subject': true,
  'f.place': true,
  'f.name': true,
  'f.genre': true,
  'f.language': true,
  'f.collection': true,
  'f.type': true,
  'f.year': true,
}).extend({
  prefix: z
    .string()
    .max(200)
    .optional()
    .openapi({
      description:
        'Only values with a word beginning with each word of this, in order; case and ' +
        'punctuation are ignored (`folk mu` lists "Folk (Music)").',
      example: 'folk',
    }),
  sort: z
    .enum(FACET_VALUE_SORTS)
    .default('count')
    .openapi({ description: '`count`: most frequent first, then A to Z; `alpha`: A to Z.' }),
  offset: z.coerce
    .number()
    .int()
    .min(0)
    .max(100_000)
    .default(0)
    .openapi({ description: 'Values to skip (from `nextOffset`).' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_FACET_VALUES_PAGE)
    .default(DEFAULT_FACET_VALUES_PAGE)
    .openapi({ description: `Values per page, 1-${MAX_FACET_VALUES_PAGE}.` }),
});

export const FacetValuePage = z
  .object({
    facet: z.enum(KEYED_FACETS),
    values: z.array(FacetValue),
    total: z
      .int()
      .min(0)
      .openapi({ description: 'Values of the facet over the matches (that `prefix` leaves).' }),
    nextOffset: z
      .int()
      .nullable()
      .openapi({ description: 'Pass as `offset` for the next page; `null` on the last page.' }),
  })
  .openapi('FacetValuePage');

export const PageQuery = z.object({
  cursor: Cursor,
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(50)
    .openapi({ description: `Page size, 1-${MAX_PAGE_SIZE}.` }),
});

export const CollectionsQuery = PageQuery.extend({
  featured: z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: '`true`: only featured collections; `false`: only the others.' }),
});

export const IdParam = z.object({ id: Uuid.openapi({ param: { name: 'id', in: 'path' } }) });

/** As the Admin API accepts them. */
const Slug = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be lowercase words joined by single hyphens');

export const CollectionIdParam = z.object({
  id: z.union([Uuid, Slug]).openapi({
    param: { name: 'id', in: 'path' },
    description: 'The collection id, or its slug (a value shaped like a UUID is read as an id).',
    example: 'colorado-photochroms',
  }),
});
