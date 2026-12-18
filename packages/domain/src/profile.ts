import { z } from 'zod';
import { edtfYearRange, isEdtf, type YearRange } from './edtf.js';
import { isXmlSafe } from './xml.js';
import {
  ACCESS_CONDITION_TYPES,
  DIGITAL_ORIGIN,
  isRightsUri,
  NAME_TYPES,
  RELATED_ITEM_TYPES,
  SUBJECT_KINDS,
  TITLE_TYPES,
  TYPE_OF_RESOURCE,
  URL_ACCESS,
  URL_USAGE,
} from './vocab.js';

/**
 * The CU MODS profile, v0 (build plan §6.5): the shape of `works.mods`. It is a JSON view of
 * the MODS 3.8 subset CU catalogs, authored in zod so that validation, the TypeScript types
 * and the emitted JSON Schema (`schema/mods-profile.schema.json`) come from one source
 * (ADR 0010).
 *
 * The profile is canonical: optional values are absent rather than empty, so every record has
 * exactly one representation and CSV/MODS round trips are identities.
 */
export const MODS_PROFILE_VERSION = '0.1.0';
export const MODS_PROFILE_ID = `urn:cdl:mods-profile:${MODS_PROFILE_VERSION}`;

const MAX_REPEATS = 500;
/** No leading or trailing whitespace (catalog values are tidy; XML round trips trim). */
const TIDY = /^\S(?:[\s\S]*\S)?$/;

function text(max: number) {
  return z
    .string()
    .max(max)
    .regex(TIDY, 'must be non-empty without leading or trailing whitespace')
    .refine(isXmlSafe, {
      message: 'contains characters XML cannot represent',
    });
}

const ShortText = text(2_000);
const LongText = text(20_000);

const Uri = z
  .string()
  .max(2_000)
  .regex(/^https?:\/\/\S+$/, 'must be an http(s) URI without whitespace')
  .refine((s) => URL.canParse(s), { message: 'must be a valid URI' })
  .meta({ format: 'uri' });

const Code = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'must be a short code such as lcsh or aat');

const Edtf = z
  .string()
  .max(100)
  .refine(isEdtf, {
    message: 'must be an EDTF level 0 or 1 date (e.g. 1923, 1923-04, 192X, 1920/1929)',
  })
  .meta({ format: 'edtf', description: 'Extended Date/Time Format, levels 0 and 1' });

function list<T extends z.ZodType>(item: T) {
  return z.array(item).min(1).max(MAX_REPEATS);
}

function nonEmpty(value: object): boolean {
  return Object.keys(value).length > 0;
}

const authorityFields = {
  authority: Code.exactOptional().meta({
    title: 'Authority',
    description: 'e.g. lcsh, naf, aat, tgn',
  }),
  authorityURI: Uri.exactOptional().meta({ title: 'Authority URI' }),
  valueURI: Uri.exactOptional().meta({ title: 'Value URI', description: 'e.g. an id.loc.gov URI' }),
};

export const TitleInfoSchema = z
  .strictObject({
    type: z.enum(TITLE_TYPES).exactOptional().meta({
      title: 'Title type',
      description: 'Absent for the primary title',
    }),
    nonSort: ShortText.exactOptional().meta({
      title: 'Non-sorting prefix',
      description: 'e.g. The',
    }),
    title: ShortText.meta({ title: 'Title' }),
    subTitle: ShortText.exactOptional().meta({ title: 'Subtitle' }),
    partNumber: ShortText.exactOptional().meta({ title: 'Part number' }),
    partName: ShortText.exactOptional().meta({ title: 'Part name' }),
  })
  .meta({ title: 'Title' });

export const NameSchema = z
  .strictObject({
    type: z.enum(NAME_TYPES).exactOptional().meta({ title: 'Name type' }),
    namePart: ShortText.meta({
      title: 'Name',
      description: 'Display form, e.g. Smith, Jane, 1850-1920',
    }),
    role: list(
      z.string().regex(/^[a-z]{3}$/, 'must be a three-letter MARC relator code such as pht'),
    )
      .exactOptional()
      .meta({ title: 'Roles', description: 'MARC relator codes (id.loc.gov/vocabulary/relators)' }),
    ...authorityFields,
  })
  .meta({ title: 'Name' });

export const TermSchema = z
  .strictObject({ value: ShortText.meta({ title: 'Term' }), ...authorityFields })
  .meta({ title: 'Term' });

export const OriginInfoSchema = z
  .strictObject({
    dateCreated: Edtf.exactOptional().meta({ title: 'Date created' }),
    dateIssued: Edtf.exactOptional().meta({ title: 'Date issued' }),
    place: list(ShortText).exactOptional().meta({ title: 'Places' }),
    publisher: list(ShortText).exactOptional().meta({ title: 'Publishers' }),
    edition: ShortText.exactOptional().meta({ title: 'Edition' }),
  })
  .refine(nonEmpty, { message: 'must have at least one value; omit it instead' })
  .meta({ title: 'Origin' });

export const PhysicalDescriptionSchema = z
  .strictObject({
    extent: list(ShortText).exactOptional().meta({ title: 'Extent' }),
    form: list(TermSchema).exactOptional().meta({ title: 'Form' }),
    internetMediaType: list(
      z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/, 'must be a MIME type such as image/tiff'),
    )
      .exactOptional()
      .meta({ title: 'Internet media types' }),
    digitalOrigin: z.enum(DIGITAL_ORIGIN).exactOptional().meta({ title: 'Digital origin' }),
    note: list(LongText).exactOptional().meta({ title: 'Physical description notes' }),
  })
  .refine(nonEmpty, { message: 'must have at least one value; omit it instead' })
  .meta({ title: 'Physical description' });

export const NoteSchema = z
  .strictObject({
    type: ShortText.exactOptional().meta({ title: 'Note type' }),
    value: LongText.meta({ title: 'Note' }),
  })
  .meta({ title: 'Note' });

export const SubjectSchema = z
  .strictObject({
    kind: z.enum(SUBJECT_KINDS).meta({ title: 'Subject kind' }),
    value: ShortText.meta({ title: 'Subject' }),
    nameType: z.enum(NAME_TYPES).exactOptional().meta({ title: 'Name type (name subjects)' }),
    ...authorityFields,
  })
  .refine((s) => s.nameType === undefined || s.kind === 'name', {
    message: 'nameType applies only to name subjects',
    path: ['nameType'],
  })
  .meta({ title: 'Subject', description: 'One heading component per subject' });

export const IdentifierSchema = z
  .strictObject({
    type: ShortText.exactOptional().meta({
      title: 'Identifier type',
      description: 'e.g. local, uri',
    }),
    value: ShortText.meta({ title: 'Identifier' }),
  })
  .meta({ title: 'Identifier' });

export const RelatedItemSchema = z
  .strictObject({
    type: z.enum(RELATED_ITEM_TYPES).meta({ title: 'Relation' }),
    title: ShortText.meta({ title: 'Title' }),
    identifier: ShortText.exactOptional().meta({ title: 'Identifier' }),
    url: Uri.exactOptional().meta({ title: 'URL' }),
  })
  .meta({ title: 'Related item', description: 'The host collection or finding aid' });

export const UrlSchema = z
  .strictObject({
    value: Uri.meta({ title: 'URL' }),
    usage: z.enum(URL_USAGE).exactOptional().meta({ title: 'Usage' }),
    access: z.enum(URL_ACCESS).exactOptional().meta({ title: 'Access' }),
    note: ShortText.exactOptional().meta({ title: 'URL note' }),
  })
  .meta({ title: 'URL' });

export const LocationSchema = z
  .strictObject({
    physicalLocation: ShortText.exactOptional().meta({ title: 'Physical location' }),
    shelfLocator: ShortText.exactOptional().meta({ title: 'Shelf locator' }),
    url: list(UrlSchema).exactOptional().meta({ title: 'URLs' }),
  })
  .refine(nonEmpty, { message: 'must have at least one value; omit it instead' })
  .meta({ title: 'Location' });

export const AccessConditionSchema = z
  .strictObject({
    type: z.enum(ACCESS_CONDITION_TYPES).meta({ title: 'Access condition type' }),
    value: LongText.exactOptional().meta({ title: 'Statement' }),
    uri: Uri.exactOptional().meta({
      title: 'Rights URI',
      description: 'rightsstatements.org or creativecommons.org URI',
    }),
  })
  .superRefine((a, ctx) => {
    if (a.value === undefined && a.uri === undefined) {
      ctx.addIssue({ code: 'custom', message: 'needs a statement, a URI or both' });
    }
    if (a.uri !== undefined && a.type === 'use and reproduction' && !isRightsUri(a.uri)) {
      ctx.addIssue({
        code: 'custom',
        path: ['uri'],
        message: 'must be a rightsstatements.org or creativecommons.org URI',
      });
    }
  })
  .meta({ title: 'Access condition' });

export const ModsRecordSchema = z
  .strictObject({
    titleInfo: list(TitleInfoSchema).meta({ title: 'Titles' }),
    name: list(NameSchema).exactOptional().meta({ title: 'Names' }),
    typeOfResource: list(z.enum(TYPE_OF_RESOURCE))
      .exactOptional()
      .meta({ title: 'Types of resource' }),
    genre: list(TermSchema).exactOptional().meta({ title: 'Genres' }),
    originInfo: OriginInfoSchema.exactOptional(),
    language: list(z.string().regex(/^[a-z]{3}$/, 'must be an ISO 639-2/B code such as eng'))
      .exactOptional()
      .meta({ title: 'Languages', description: 'ISO 639-2/B codes' }),
    physicalDescription: PhysicalDescriptionSchema.exactOptional(),
    abstract: list(LongText).exactOptional().meta({ title: 'Abstracts' }),
    note: list(NoteSchema).exactOptional().meta({ title: 'Notes' }),
    subject: list(SubjectSchema).exactOptional().meta({ title: 'Subjects' }),
    relatedItem: list(RelatedItemSchema).exactOptional().meta({ title: 'Related items' }),
    identifier: list(IdentifierSchema).exactOptional().meta({ title: 'Identifiers' }),
    location: LocationSchema.exactOptional(),
    accessCondition: list(AccessConditionSchema)
      .exactOptional()
      .meta({ title: 'Access conditions' }),
  })
  .superRefine((record, ctx) => {
    const primary = record.titleInfo.filter((t) => t.type === undefined).length;
    if (primary !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['titleInfo'],
        message: `needs exactly one primary title (a title without a type); found ${primary}`,
      });
    }
  })
  .meta({
    title: `CU MODS profile ${MODS_PROFILE_VERSION}`,
    description:
      'Descriptive metadata for a Cloud Digital Library work: a JSON view of a MODS 3.8 subset.',
  });

export type ModsRecord = z.infer<typeof ModsRecordSchema>;
export type TitleInfo = z.infer<typeof TitleInfoSchema>;
export type Name = z.infer<typeof NameSchema>;
export type Term = z.infer<typeof TermSchema>;
export type OriginInfo = z.infer<typeof OriginInfoSchema>;
export type PhysicalDescription = z.infer<typeof PhysicalDescriptionSchema>;
export type Note = z.infer<typeof NoteSchema>;
export type Subject = z.infer<typeof SubjectSchema>;
export type Identifier = z.infer<typeof IdentifierSchema>;
export type RelatedItem = z.infer<typeof RelatedItemSchema>;
export type Url = z.infer<typeof UrlSchema>;
export type Location = z.infer<typeof LocationSchema>;
export type AccessCondition = z.infer<typeof AccessConditionSchema>;

/** One problem with a record. `path` points into the record, e.g. `['name', 1, 'role', 0]`. */
export interface ProfileIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export type ValidationResult =
  | { readonly ok: true; readonly record: ModsRecord }
  | { readonly ok: false; readonly issues: readonly ProfileIssue[] };

/** Validates an unknown value against the profile. */
export function validateRecord(value: unknown): ValidationResult {
  const result = ModsRecordSchema.safeParse(value);
  if (result.success) return { ok: true, record: result.data };
  return {
    ok: false,
    issues: result.error.issues.map((issue) => ({
      path: issue.path.map((key) => (typeof key === 'symbol' ? String(key) : key)),
      message: issue.message,
    })),
  };
}

/** Formats an issue path as `name[2].role[1]` (1-based, as catalogers count). */
export function formatPath(path: readonly (string | number)[]): string {
  return path
    .map((key, index) => (typeof key === 'number' ? `[${key + 1}]` : index === 0 ? key : `.${key}`))
    .join('');
}

/**
 * The years a record's dates span: the union of `originInfo.dateCreated` and `dateIssued`,
 * where a `null` end is open. `undefined` when the record has neither date. Stored with each
 * work for year facets and range filters.
 */
export function recordYearRange(record: ModsRecord): YearRange | undefined {
  const ranges = [record.originInfo?.dateCreated, record.originInfo?.dateIssued]
    .filter((date) => date !== undefined)
    .map(edtfYearRange)
    .filter((range) => range !== undefined);
  if (ranges.length === 0) return undefined;
  const starts = ranges.map((range) => range.start);
  const ends = ranges.map((range) => range.end);
  return {
    start: starts.includes(null) ? null : Math.min(...(starts as number[])),
    end: ends.includes(null) ? null : Math.max(...(ends as number[])),
  };
}

/** The profile as JSON Schema (draft 2020-12), the form served by `GET /profile`. */
export function profileJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(ModsRecordSchema, {
    target: 'draft-2020-12',
  }) as Record<string, unknown>;
  return {
    $schema,
    $id: MODS_PROFILE_ID,
    $comment:
      'Generated from packages/domain/src/profile.ts; do not edit. Rules JSON Schema cannot ' +
      'express (EDTF validity, exactly one primary title, rights URIs, XML-safe text) are ' +
      'enforced by validateRecord in @cdl/domain.',
    ...rest,
  };
}
