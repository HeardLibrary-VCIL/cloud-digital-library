import { z } from '@hono/zod-openapi';
import {
  BATCH_STATUSES,
  CODED_TERM_SCHEMES,
  DERIVATIVE_STATUSES,
  EXPORT_FORMATS,
  EXPORT_STATUSES,
  FILE_SET_ROLES,
  FILE_SET_STATUSES,
  IMPORT_ROW_STATUSES,
  IMPORT_STATUSES,
  MAX_BULK_WORK_IDS,
  MAX_PAGE_LIST,
  MAX_PAGE_SIZE,
  MEDIA_KINDS,
  ROW_STATUSES,
  TEXT_ENGINES,
  VISIBILITIES,
  WORK_BEHAVIORS,
  WORK_TYPES,
} from '@cdl/db';
import { ModsRecordSchema } from '@cdl/domain';
import { MAX_FILE_BYTES, MAX_SHEET_BYTES, uploadPathProblem } from '@cdl/ingest/layout';
import { MAX_EXPORT_WORK_IDS, MAX_IMPORT_SHEET_BYTES } from '@cdl/metadata-jobs/layout';
import { ROLES } from './auth.js';
import { PROBLEMS } from './problem.js';

/**
 * Request and response shapes of the Admin API. zod validates requests and is the source of
 * `openapi/admin.json` (ADR 0019). The MODS record schema is `@cdl/domain`'s; its OpenAPI
 * component is replaced by the profile's own JSON Schema when the document is emitted, because
 * the zod-to-OpenAPI converter does not understand exact-optional properties.
 */

// Wrapped: zod 4 attaches `.openapi()` to schemas created after @hono/zod-openapi loaded, and
// the domain schema may have been created before.
export const ModsRecord = z.lazy(() => ModsRecordSchema).openapi('ModsRecord');

const Uuid = z.uuid().openapi({ example: '0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d' });
const Timestamp = z.iso.datetime().openapi({ example: '2026-10-08T12:00:00.000Z' });
const Username = z.string().openapi({ example: 'jdoe' });

/** Single-line text without surrounding whitespace. */
function line(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(/^\S(?:[^\r\n]*\S)?$/, 'must be one line without leading or trailing whitespace');
}

const AccessionNumber = line(200).openapi({ example: 'COU-PH-0001' });
const Slug = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be lowercase words joined by single hyphens')
  .openapi({ example: 'chautauqua-photographs' });

export const Visibility = z.enum(VISIBILITIES).openapi('Visibility');
export const WorkType = z.enum(WORK_TYPES).openapi('WorkType');
export const WorkBehavior = z.enum(WORK_BEHAVIORS).openapi('WorkBehavior');

export const Problem = z
  .object({
    type: z.string().openapi({ example: 'urn:cdl:problem:precondition-failed' }),
    title: z.string(),
    status: z.int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
    errors: z
      .array(
        z.object({
          in: z.enum(['body', 'path', 'query', 'header']),
          pointer: z.string().openapi({ example: '/mods/titleInfo/0/title' }),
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

export const Me = z
  .object({
    sub: z.string(),
    username: Username,
    groups: z.array(z.string()),
    role: z.enum(ROLES).nullable(),
  })
  .openapi('Me');

export const CodedTermScheme = z.enum(CODED_TERM_SCHEMES).openapi('CodedTermScheme');

export const CodedTerm = z
  .object({
    id: z.string().openapi({ example: 'http://rightsstatements.org/vocab/InC/1.0/' }),
    code: z.string().openapi({ example: 'InC' }),
    label: z.string().openapi({ example: 'In Copyright' }),
    description: z.string().nullable(),
    deprecated: z.boolean(),
  })
  .openapi('CodedTerm');

export const Work = z
  .object({
    id: Uuid,
    accessionNumber: AccessionNumber,
    workType: WorkType,
    behavior: WorkBehavior.nullable(),
    visibility: Visibility,
    published: z.boolean(),
    profileVersion: z.string(),
    mods: ModsRecord,
    representativeFileSetId: Uuid.nullable(),
    yearStart: z.int().nullable(),
    yearEnd: z.int().nullable(),
    version: z.int().min(1),
    createdAt: Timestamp,
    createdBy: Username.nullable(),
    updatedAt: Timestamp,
    updatedBy: Username.nullable(),
  })
  .openapi('Work');

export const WorkSummary = z
  .object({
    id: Uuid,
    accessionNumber: AccessionNumber,
    title: z.string().nullable(),
    workType: WorkType,
    visibility: Visibility,
    published: z.boolean(),
    version: z.int().min(1),
    updatedAt: Timestamp,
  })
  .openapi('WorkSummary');

export const WorkCreate = z
  .strictObject({
    accessionNumber: AccessionNumber,
    mods: ModsRecord,
    workType: WorkType.optional(),
    behavior: WorkBehavior.nullable().optional(),
    visibility: Visibility.optional(),
  })
  .openapi('WorkCreate');

export const WorkPatch = z
  .strictObject({
    accessionNumber: AccessionNumber.optional(),
    mods: ModsRecord.optional(),
    workType: WorkType.optional(),
    behavior: WorkBehavior.nullable().optional(),
    visibility: Visibility.optional(),
    published: z.boolean().optional().openapi({
      description: 'Publishing a work with visibility `public` shows it in the Public API.',
    }),
  })
  .refine((patch) => Object.keys(patch).length > 0, { message: 'must change at least one field' })
  .openapi('WorkPatch', { description: 'Present fields replace their values; `mods` is whole.' });

export const WorkRevision = z
  .object({
    version: z.int().min(1),
    createdAt: Timestamp,
    createdBy: Username.nullable(),
    snapshot: z
      .record(z.string(), z.unknown())
      .openapi({ description: 'The work as it was after this version was written.' }),
  })
  .openapi('WorkRevision');

const Description = z.string().min(1).max(10_000);

export const Collection = z
  .object({
    id: Uuid,
    slug: Slug,
    title: z.string(),
    description: z.string().nullable(),
    visibility: Visibility,
    published: z.boolean(),
    featured: z.boolean(),
    representativeWorkId: Uuid.nullable(),
    version: z.int().min(1),
    createdAt: Timestamp,
    createdBy: Username.nullable(),
    updatedAt: Timestamp,
    updatedBy: Username.nullable(),
  })
  .openapi('Collection');

export const CollectionSummary = Collection.extend({
  workCount: z.int().min(0),
  thumbnailFileSetIds: z.array(Uuid).max(2).openapi({
    description:
      'Up to two file sets with an image pyramid, for `/iiif/3/{id}/…` thumbnails: the representative work’s first, then the members’ in collection order.',
  }),
}).openapi('CollectionSummary');

export const CollectionCreate = z
  .strictObject({
    slug: Slug,
    title: line(500),
    description: Description.nullable().optional(),
    visibility: Visibility.optional(),
    published: z.boolean().optional(),
    featured: z.boolean().optional(),
    representativeWorkId: Uuid.nullable().optional(),
  })
  .openapi('CollectionCreate');

export const CollectionPatch = z
  .strictObject({
    slug: Slug.optional(),
    title: line(500).optional(),
    description: Description.nullable().optional(),
    visibility: Visibility.optional(),
    published: z.boolean().optional(),
    featured: z.boolean().optional(),
    representativeWorkId: Uuid.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, { message: 'must change at least one field' })
  .openapi('CollectionPatch', { description: 'Present fields replace their values.' });

export const Membership = z
  .object({
    collectionId: Uuid,
    workId: Uuid,
    position: z.int().min(1),
    createdAt: Timestamp,
  })
  .openapi('Membership');

export const MembershipPut = z
  .strictObject({
    position: z
      .int()
      .min(1)
      .max(2_147_483_647)
      .optional()
      .openapi({ description: 'Defaults to after the last member (new) or unchanged (existing).' }),
  })
  .openapi('MembershipPut');

export function page<T extends z.ZodType>(item: T, name: string) {
  return z
    .object({
      items: z.array(item),
      nextCursor: z
        .string()
        .nullable()
        .openapi({ description: 'Pass as `cursor` for the next page; `null` on the last page.' }),
    })
    .openapi(name);
}

export const PageQuery = z.object({
  cursor: z.string().max(200).optional().openapi({ description: 'From `nextCursor`.' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(50)
    .openapi({ description: `Page size, 1-${MAX_PAGE_SIZE}.` }),
});

export const IdParam = z.object({ id: Uuid.openapi({ param: { name: 'id', in: 'path' } }) });
export const MembershipParams = z.object({
  id: Uuid.openapi({ param: { name: 'id', in: 'path' } }),
  workId: Uuid.openapi({ param: { name: 'workId', in: 'path' } }),
});

export const IfMatch = z.object({
  'if-match': z.string().optional().openapi({
    description:
      'The ETag of the version being changed. Required (428 without it); 412 when stale.',
    example: '"3"',
  }),
});

// --- ingest batches (ADR 0023) ---

export const BatchStatus = z.enum(BATCH_STATUSES).openapi('BatchStatus');
export const RowStatus = z.enum(ROW_STATUSES).openapi('RowStatus');

export const Issue = z
  .object({
    code: z.string().openapi({ example: 'file-missing' }),
    message: z.string().openapi({ example: 'was not uploaded to this batch' }),
    row: z.int().min(1).optional().openapi({ description: 'Spreadsheet row (the header is 1).' }),
    column: z.string().optional().openapi({ example: 'filename' }),
    repeat: z.int().min(1).optional().openapi({ description: '1-based position in a repeat.' }),
  })
  .openapi('Issue', {
    description:
      'A validation problem. `code` is stable; see ADR 0023 for the list of sheet and row codes.',
  });

const TRANSCRIBE_DESCRIPTION =
  'Transcribe the speech of each video and audio access file with Amazon Transcribe (about ' +
  '$0.36 per hour of audio), for search inside the recordings. Files without an audio track are ' +
  'never sent.';

/** The batch's processing options as approved, every option present. */
export const BatchProcessingResolved = z
  .object({
    transcribe: z.boolean().openapi({ description: TRANSCRIBE_DESCRIPTION }),
  })
  .openapi('BatchProcessingResolved', {
    description: "How the batch's files are processed, set at approval (defaults before it: off).",
  });

/** Processing options named at approval; absent ones take their defaults. */
export const BatchProcessing = z
  .strictObject({
    transcribe: z
      .boolean()
      .optional()
      .openapi({ description: `${TRANSCRIBE_DESCRIPTION} Default false.` }),
  })
  .openapi('BatchProcessing', {
    description: "How the batch's files are processed. More options may follow, each optional.",
  });

export const Batch = z
  .object({
    id: Uuid,
    label: z.string().nullable(),
    status: BatchStatus,
    rowCount: z.int().min(0),
    okCount: z.int().min(0),
    errorCount: z.int().min(0),
    issues: z.array(Issue).openapi({ description: 'Problems with the sheet as a whole.' }),
    sheetKey: z.string().nullable().openapi({ description: 'The validated sheet in S3.' }),
    validatedAt: Timestamp.nullable(),
    approvedAt: Timestamp.nullable(),
    approvedBy: Username.nullable(),
    publishOnCompletion: z.boolean().openapi({
      description: 'Set at approval: each work is published once its last file set is processed.',
    }),
    collectionId: Uuid.nullable().openapi({
      description:
        'Set at approval: each work is added to this collection once its last file set is ' +
        'processed (null: none, or the collection was deleted).',
    }),
    processing: BatchProcessingResolved,
    version: z.int().min(1),
    createdAt: Timestamp,
    createdBy: Username.nullable(),
    updatedAt: Timestamp,
    updatedBy: Username.nullable(),
  })
  .openapi('Batch');

export const BatchApprove = z
  .strictObject({
    publishOnCompletion: z
      .boolean()
      .optional()
      .openapi({
        description:
          'Publish each work when its last file set is processed (default false). Works with a ' +
          'failed file set stay unpublished.',
      }),
    collectionId: Uuid.nullable()
      .optional()
      .openapi({
        description:
          'Add each work to this collection, after its last member, when its last file set is ' +
          'processed (default none).',
      }),
    processing: BatchProcessing.optional(),
  })
  .openapi('BatchApprove', {
    description:
      'Completion options (ADR 0044) and processing options. Approving again at the new version ' +
      'is a no-op; naming other options than the approval recorded is a conflict (409).',
  });

export const BatchDetail = Batch.extend({
  rowCounts: z
    .record(RowStatus, z.int().min(0))
    .openapi({ description: 'Rows per status: validation and processing progress.' }),
}).openapi('BatchDetail');

export const BatchCreate = z
  .strictObject({ label: line(200).nullable().optional() })
  .openapi('BatchCreate');

export const IdempotencyKey = z.object({
  'idempotency-key': z
    .string()
    .min(1)
    .max(200)
    .regex(/^[\x21-\x7E]+$/, 'must be printable ASCII without spaces')
    .optional()
    .openapi({
      description:
        'Makes retries safe: a repeated create with the same key (same user and label) returns ' +
        'the batch the first one made.',
      example: '6f1d2b6e-batch-1',
    }),
});

const UploadPath = z
  .string()
  .superRefine((path, ctx) => {
    const problem = uploadPathProblem(path);
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
  })
  .openapi({
    description: "The file's path within the batch, as the sheet's `filename` column names it.",
    example: 'box 1/0001.tif',
  });

const ContentType = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/, 'must be a media type')
  .openapi({ example: 'image/tiff' });

export const UploadsRequest = z
  .strictObject({
    sheet: z
      .strictObject({ size: z.int().min(1).max(MAX_SHEET_BYTES) })
      .optional()
      .openapi({ description: 'Request a URL for the sheet (text/csv) of this size in bytes.' }),
    files: z
      .array(
        z.strictObject({
          path: UploadPath,
          contentType: ContentType,
          size: z.int().min(1).max(MAX_FILE_BYTES).openapi({ description: 'Exact size in bytes.' }),
        }),
      )
      .min(1)
      .max(100)
      .optional(),
  })
  .refine((body) => body.sheet !== undefined || body.files !== undefined, {
    message: 'must request the sheet, files or both',
  })
  .refine(
    (body) => new Set(body.files?.map((file) => file.path)).size === (body.files?.length ?? 0),
    { message: 'must not name a path twice', path: ['files'] },
  )
  .openapi('UploadsRequest');

const uploadShape = {
  key: z.string().openapi({ description: 'Object key in the stage ingest bucket.' }),
  url: z.url().openapi({ description: 'Presigned URL: PUT the bytes here.' }),
  method: z.literal('PUT'),
  headers: z
    .record(z.string(), z.string())
    .openapi({ description: 'Send exactly these headers; Content-Length must equal `size`.' }),
};

const Upload = z.object(uploadShape).openapi('Upload');

export const Uploads = z
  .object({
    sheet: Upload.nullable(),
    files: z.array(Upload.extend({ path: z.string() }).openapi('FileUpload')),
    expiresAt: Timestamp,
  })
  .openapi('Uploads');

export const IngestRowData = z
  .object({
    cells: z
      .record(z.string(), z.string())
      .openapi({ description: 'Every non-empty cell of the row, by column header.' }),
    workAccessionNumber: z.string().optional(),
    fileAccessionNumber: z.string().optional(),
    filename: z.string().optional(),
    role: z.enum(FILE_SET_ROLES).optional(),
    label: z.string().optional(),
    workRow: z.int().optional().openapi({ description: 'The row that describes the work.' }),
    work: z
      .object({
        workType: WorkType,
        visibility: Visibility,
        behavior: WorkBehavior.nullable(),
        mods: ModsRecord,
      })
      .optional()
      .openapi({ description: 'The work to create, on its describing row once valid.' }),
    file: z
      .object({
        key: z.string(),
        size: z.int().min(0),
        etag: z.string(),
        mime: z.string().openapi({ example: 'image/tiff' }),
      })
      .optional()
      .openapi({ description: 'The uploaded file as validation found it.' }),
    warnings: z.array(Issue).optional().openapi({
      description:
        'What validation noticed but does not refuse, such as a "|" that split an abstract or a note.',
    }),
  })
  .openapi('IngestRowData');

export const BatchRow = z
  .object({
    row: z.int().min(2).openapi({ description: 'Spreadsheet row (the header is 1).' }),
    status: RowStatus,
    data: IngestRowData,
    errors: z.array(Issue),
    workId: Uuid.nullable(),
    fileSetId: Uuid.nullable(),
  })
  .openapi('BatchRow');

export const BatchRowsQuery = PageQuery.extend({
  status: RowStatus.optional().openapi({ description: 'Only rows in this status.' }),
});

/** A repeatable query parameter: one value arrives as a string, several as an array. */
function repeated<T extends z.ZodType>(item: T, description: string) {
  return z
    .preprocess((value) => (typeof value === 'string' ? [value] : value), z.array(item).max(10))
    .optional()
    .openapi({ description: `${description} Repeat to require several (AND); at most 10.` });
}

/** A year (`1898`) or an inclusive range (`1890-1899`); negative years are BCE (`-3650--3641`). */
export const YEAR_RANGE = /^(-?\d{1,4})(?:-(-?\d{1,4}))?$/;

export const WorkListQuery = PageQuery.extend({
  q: z
    .string()
    .max(500)
    .optional()
    .openapi({
      description:
        'Keywords (web-search syntax: quotes, `or`, `-`) matched against titles, names, ' +
        'subjects and notes, the last one also as a prefix (as `GET /api/v1/search`), or the ' +
        'start of an accession number.',
      example: 'flatirons',
    }),
  'f.collection': repeated(Uuid, 'Only members of this collection.'),
  'f.genre': repeated(z.string().min(1).max(500), 'Only works with this genre.'),
  'f.visibility': Visibility.optional().openapi({
    description: 'Only works with this visibility.',
  }),
  'f.published': z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: 'Only published (`true`) or unpublished (`false`) works.' }),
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
  facets: z.enum(['true', 'false']).optional().openapi({
    description:
      '`true` adds `total` and `facets` (counts over every matching work, not just this page).',
  }),
});

export const WorkFacetValue = z
  .object({
    value: z.string().openapi({ description: 'Pass back as the matching `f.*` parameter.' }),
    label: z.string(),
    count: z.int().min(0),
  })
  .openapi('WorkFacetValue');

const workFacetList = (description: string) => z.array(WorkFacetValue).openapi({ description });

export const WorkFacets = z
  .object({
    visibility: workFacetList('Every visibility, zero counts included.'),
    published: workFacetList('`true` then `false`, zero counts included.'),
    collection: workFacetList(
      'Collections of any visibility (value: id, label: title), most frequent first.',
    ),
    genre: workFacetList('Genres, most frequent first.'),
    year: workFacetList(
      'Decades (value: `1890-1899`) in order; works whose dates span more than a century are ' +
        'not counted here.',
    ),
  })
  .openapi('WorkFacets');

export const WorkSummaryPage = z
  .object({
    items: z.array(WorkSummary),
    nextCursor: z
      .string()
      .nullable()
      .openapi({ description: 'Pass as `cursor` for the next page; `null` on the last page.' }),
    total: z
      .int()
      .min(0)
      .optional()
      .openapi({ description: 'Matching works, with `facets=true`.' }),
    facets: WorkFacets.optional(),
  })
  .openapi('WorkSummaryPage');

export const FileSetRole = z.enum(FILE_SET_ROLES).openapi('FileSetRole', {
  description: '`A` access, `P` preservation.',
});

export const FileSetDelivery = z
  .object({
    hls: z.string().optional().openapi({
      description: 'Same-origin path of the HLS main playlist (`/media/.../hls/index.m3u8`).',
    }),
    captions: z
      .array(z.object({ language: z.string(), path: z.string() }))
      .openapi({ description: 'WebVTT caption tracks, by language.' }),
    download: z.string().optional().openapi({ description: 'Path of the download copy.' }),
  })
  .openapi('FileSetDelivery', {
    description: 'What the stage serves of the file set at `/media/*` (ADR 0032).',
  });

export const FileSet = z
  .object({
    id: Uuid,
    role: FileSetRole,
    rank: z.int(),
    accessionNumber: z.string(),
    label: z.string().nullable(),
    mime: z.string().nullable(),
    size: z.int().nullable(),
    width: z.int().nullable(),
    height: z.int().nullable(),
    status: z.enum(FILE_SET_STATUSES),
    hasImage: z.boolean().openapi({
      description:
        'The file set has its own image (an image, a video poster, a PDF cover): ' +
        '`/iiif/3/{id}/info.json` serves it.',
    }),
    mediaKind: z.enum(MEDIA_KINDS).nullable().openapi({
      description: 'What the file holds, from its sniffed media type; null until processed.',
    }),
    durationMs: z.int().nullable().openapi({ description: 'Running time of video and audio.' }),
    pageCount: z.int().nullable().openapi({
      description: 'Pages of a PDF; list them with `/works/{id}/file-sets/{fileSetId}/pages`.',
    }),
    media: z
      .record(z.string(), z.unknown())
      .nullable()
      .openapi({
        description:
          'What MediaConvert Probe found in a video or audio file: container, duration, ' +
          'video (codec, size, display size, frame rate, interlacing, rotation) and audio ' +
          '(codec, channels, sample rate).',
      }),
    delivery: FileSetDelivery,
    updatedAt: Timestamp,
  })
  .openapi('FileSet');

export const FileSetList = z.object({ items: z.array(FileSet) }).openapi('FileSetList');

export const FileSetPage = z
  .object({
    id: Uuid.openapi({ description: 'The page image: `/iiif/3/{id}/info.json` once complete.' }),
    seq: z.int().min(1).openapi({ description: 'Page number, from 1.' }),
    label: z.string().nullable().openapi({ description: "The PDF's page label, else `p. N`." }),
    width: z.int().nullable(),
    height: z.int().nullable(),
    status: z.enum(DERIVATIVE_STATUSES),
    textEngine: z
      .enum(TEXT_ENGINES)
      .nullable()
      .openapi({
        description:
          "Where the page's text came from (S16e): the PDF's own text layer, or Textract's OCR of " +
          'the page; null while the page has none. Read it with `.../pages/{seq}/text`.',
      }),
  })
  .openapi('FileSetPage');

export const PageWord = z
  .tuple([
    z.int().min(0),
    z.int().min(0),
    z.int().min(0),
    z.int().min(0),
    z.string(),
    z.number().min(0).max(100),
  ])
  .openapi('PageWord', {
    description:
      'A word of a page: `[x, y, w, h, word, confidence]`, the box in the pixels of the page ' +
      'image (its IIIF canvas), confidence 0-100 (100 for a text layer).',
    example: [150, 268, 64, 33, 'Chautauqua', 99.6],
  });

export const FileSetPageText = z
  .object({
    pageId: Uuid.openapi({ description: 'The page image (`/iiif/3/{pageId}`).' }),
    seq: z.int().min(1),
    label: z.string().nullable(),
    width: z.int().nullable().openapi({ description: 'Width of the page image, in pixels.' }),
    height: z.int().nullable(),
    engine: z.enum(TEXT_ENGINES),
    text: z.string().openapi({ description: 'The text in reading order, a line per line.' }),
    words: z.array(PageWord).openapi({ description: 'The words in reading order.' }),
    confidence: z.number().nullable().openapi({
      description: 'Mean word confidence of OCR (0-100); null for a text layer.',
    }),
    updatedAt: Timestamp,
  })
  .openapi('FileSetPageText');

export const FileSetPagesQuery = z.object({
  cursor: z.string().max(200).optional().openapi({ description: 'From `nextCursor`.' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_LIST)
    .default(MAX_PAGE_LIST)
    .openapi({ description: `Page size, 1-${MAX_PAGE_LIST}.` }),
});

export const WorkFileSetParams = z.object({
  id: Uuid.openapi({ param: { name: 'id', in: 'path' } }),
  fileSetId: Uuid.openapi({ param: { name: 'fileSetId', in: 'path' } }),
});

export const WorkFileSetPageParams = WorkFileSetParams.extend({
  seq: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .openapi({ param: { name: 'seq', in: 'path' }, description: 'Page number, from 1.' }),
});

export const FileSetOrder = z
  .strictObject({
    role: FileSetRole,
    fileSetIds: z
      .array(Uuid)
      .max(10_000)
      .openapi({ description: 'Every file set of the role, once each, in the new order.' }),
  })
  .openapi('FileSetOrder');

export const WorkCollection = z
  .object({ id: Uuid, slug: Slug, title: z.string(), position: z.int().min(1) })
  .openapi('WorkCollection');

export const WorkCollectionList = z
  .object({ items: z.array(WorkCollection) })
  .openapi('WorkCollectionList');

// --- metadata exports and re-imports (ADR 0027) ---

export const ExportFormat = z.enum(EXPORT_FORMATS).openapi('ExportFormat', {
  description: '`csv`: the metadata sheet (re-importable); `mods`: a zip of MODS 3.8 documents.',
});
export const ExportStatus = z.enum(EXPORT_STATUSES).openapi('ExportStatus');

const ExportSelection = z
  .strictObject({
    q: z.string().trim().min(1).max(500).optional().openapi({
      description: 'Keywords or an accession-number prefix, as `GET /works?q=`.',
    }),
    collectionId: Uuid.optional().openapi({ description: 'Only members of this collection.' }),
    workIds: z
      .array(Uuid)
      .min(1)
      .max(MAX_EXPORT_WORK_IDS)
      .optional()
      .openapi({ description: 'Only these works.' }),
  })
  .openapi('ExportSelection', {
    description: 'Every given filter applies; none exports every work.',
  });

export const ExportCreate = z
  .strictObject({ format: ExportFormat, selection: ExportSelection.optional() })
  .openapi('ExportCreate');

export const Export = z
  .object({
    id: Uuid,
    format: ExportFormat,
    status: ExportStatus,
    selection: ExportSelection,
    workCount: z.int().min(0).openapi({ description: 'Works the selection matched.' }),
    processedCount: z.int().min(0).openapi({ description: 'Works written so far.' }),
    fileName: z.string().nullable().openapi({ description: 'The download name, once completed.' }),
    size: z.int().min(0).nullable().openapi({ description: 'Bytes, once completed.' }),
    error: z.string().nullable(),
    downloadUrl: z
      .url()
      .nullable()
      .openapi({
        description:
          'A presigned URL of the file, valid for 5 minutes; only on `GET /exports/{id}` of a ' +
          'completed export.',
      }),
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    version: z.int().min(1),
    createdAt: Timestamp,
    createdBy: Username.nullable(),
  })
  .openapi('Export');

export const ImportStatus = z.enum(IMPORT_STATUSES).openapi('ImportStatus');
export const ImportRowStatus = z.enum(IMPORT_ROW_STATUSES).openapi('ImportRowStatus', {
  description:
    'Validation: `valid` (will change), `unchanged` or `invalid`; applying: `updated` or `failed`.',
});

export const MetadataImport = z
  .object({
    id: Uuid,
    label: z.string().nullable(),
    status: ImportStatus,
    rowCount: z.int().min(0),
    updatedCount: z.int().min(0),
    unchangedCount: z.int().min(0),
    errorCount: z.int().min(0),
    issues: z.array(Issue).openapi({ description: 'Problems with the sheet as a whole.' }),
    startedAt: Timestamp.nullable(),
    startedBy: Username.nullable(),
    finishedAt: Timestamp.nullable(),
    version: z.int().min(1),
    createdAt: Timestamp,
    createdBy: Username.nullable(),
  })
  .openapi('MetadataImport');

export const ImportCreate = z
  .strictObject({
    label: line(200).nullable().optional(),
    sheet: z
      .strictObject({ size: z.int().min(1).max(MAX_IMPORT_SHEET_BYTES) })
      .openapi({ description: 'The sheet (text/csv) to upload, by its exact size in bytes.' }),
  })
  .openapi('ImportCreate');

export const ImportCreated = z
  .object({
    import: MetadataImport,
    // Its own component: the converter documents `Upload` as nullable (`Uploads.sheet`).
    upload: z.object(uploadShape).openapi('SheetUpload'),
    expiresAt: Timestamp,
  })
  .openapi('ImportCreated');

export const ImportRow = z
  .object({
    row: z.int().min(2).openapi({ description: 'Spreadsheet row (the header is 1).' }),
    status: ImportRowStatus,
    workId: Uuid.nullable(),
    accessionNumber: z.string().nullable(),
    expectedVersion: z.int().nullable().openapi({ description: 'The version the sheet names.' }),
    newVersion: z.int().nullable().openapi({ description: 'The version the import wrote.' }),
    errors: z.array(Issue),
  })
  .openapi('ImportRow');

export const ImportRowsQuery = PageQuery.extend({
  status: ImportRowStatus.optional().openapi({ description: 'Only rows in this status.' }),
});

// --- bulk publication and membership (ADR 0044) ---

const BulkCursor = z.string().max(200).optional().openapi({
  description: 'The `nextCursor` of the previous response, to continue; absent to start.',
});

export const BulkSelection = z
  .union([
    z
      .strictObject({
        workIds: z
          .array(Uuid)
          .min(1)
          .max(MAX_BULK_WORK_IDS)
          .openapi({ description: 'These works (ids that are no works are listed in `missing`).' }),
        cursor: BulkCursor,
      })
      .openapi('BulkWorkIds'),
    z
      .strictObject({
        batchId: Uuid.openapi({ description: 'Every work this ingest batch created.' }),
        cursor: BulkCursor,
      })
      .openapi('BulkBatch'),
  ])
  .openapi('BulkSelection', {
    description:
      `Up to ${MAX_BULK_WORK_IDS} work ids, or a batch. Send the same body again with ` +
      '`cursor` set to the last `nextCursor` until it is null.',
  });

export const BulkResult = z
  .object({
    matched: z
      .int()
      .min(0)
      .openapi({ description: 'Works of the selection this request reached.' }),
    changed: z.int().min(0).openapi({
      description: 'Of those, the works it changed; the others were already as requested.',
    }),
    missing: z
      .array(Uuid)
      .openapi({ description: 'Requested work ids that are no works (work id selections).' }),
    nextCursor: z.string().nullable().openapi({
      description:
        'Send the same body with this `cursor` to continue; `null` when the selection is done.',
    }),
  })
  .openapi('BulkResult', {
    description:
      'Each changed work got a new version (ETag), a revision, its search document rebuilt and ' +
      'its outbox event, as the single-work write gives it.',
  });
