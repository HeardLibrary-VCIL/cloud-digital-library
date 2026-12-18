import type { SUBJECT_KINDS } from '@cdl/domain';
import type { WorkType } from '@cdl/db';

/**
 * The declarative part of the LUNA converter: per export schema, which columns become which
 * part of a MODS profile record. A rule names a `target` (what it builds) and the `columns` it
 * reads, by role. A column is an exact header or a pattern over headers; a pattern's named
 * groups (LUNA's repeat number `n`, a field number `k`) tell the occurrences of a repeated field
 * apart, so `subject#3` and `subjectAuthorityUsed#3` describe one subject. Every header of an
 * export is claimed by exactly one rule (`skip` rules say why a column is left out); headers no
 * rule claims are reported as unmapped.
 */

export type Target =
  /** The primary title (`value`); further values become alternative titles. */
  | 'title'
  | 'alternativeTitle'
  /** A name: `namePart`, `type`, `role` (term), `roleUri`, `uri` (authority URI or "local"). */
  | 'name'
  /** typeOfResource from `value` (a label) and/or `uri` (an id.loc.gov resource type). */
  | 'typeOfResource'
  /** A genre term: `value`, `uri` (authority URI or code). */
  | 'genre'
  /** A subject of `kind`: `value`, `uri` (authority URI, `GNIS: <id>` or "local"). */
  | 'subject'
  /** originInfo.dateCreated (EDTF). */
  | 'dateCreated'
  | 'place'
  | 'publisher'
  /** physicalDescription.extent. */
  | 'extent'
  /** physicalDescription.form: `value`, `uri`. */
  | 'form'
  /** physicalDescription.internetMediaType. */
  | 'mediaType'
  | 'digitalOrigin'
  /** physicalDescription.note: `value`. */
  | 'physicalNote'
  /** One physicalDescription.note listing the non-empty cells of the occurrence by `labels`. */
  | 'technicalNote'
  | 'abstract'
  /** A note of `type` (or the occurrence's `type` cell). */
  | 'note'
  /** PBCore descriptions: `value` with `type`; "Program" is the abstract, others are notes. */
  | 'description'
  /** A relation the profile has no relatedItem type for, kept as a note: `title`, `type`, `identifier`, `url`. */
  | 'relationNote'
  /** A language: `value` (name), `uri`, `code`. */
  | 'language'
  /** An identifier of `type`; with `stem` the file extension is dropped. */
  | 'identifier'
  /** An ARK: identifier of type `ark` and the record's URL. */
  | 'ark'
  | 'physicalLocation'
  | 'shelfLocator'
  /** accessCondition "use and reproduction": `value` (statement), `uri`. */
  | 'rights'
  /** relatedItem type host: the collection's title. */
  | 'host'
  /** VRA inscriptions: inscribed text, old file names (identifiers), cataloger's notes. */
  | 'inscription'
  /** PBCore annotations: notes, except bare cataloger initials. */
  | 'annotation'
  /** The record's media file name in LUNA (the sheet's `filename`); the first non-URL one counts. */
  | 'media'
  /** The file set's label in the sheet. */
  | 'label'
  /** The LUNA record id (identifier type `luna`). */
  | 'recordId'
  /** Read but left out, for `reason`. */
  | 'skip';

export interface Rule {
  readonly target: Target;
  readonly columns: Readonly<Record<string, string | RegExp>>;
  readonly kind?: (typeof SUBJECT_KINDS)[number];
  readonly type?: string;
  readonly stem?: boolean;
  /** `technicalNote`: role -> label, in note order. */
  readonly labels?: Readonly<Record<string, string>>;
  /** `skip`: why. */
  readonly reason?: string;
}

export interface LunaSchema {
  /** Short name used on the command line. */
  readonly id: string;
  readonly title: string;
  /** Headers every export of this schema has (used to recognise it). */
  readonly signature: readonly string[];
  /** The work type of every record. */
  readonly workType: WorkType;
  readonly rules: readonly Rule[];
}

const n = (field: string) => new RegExp(`^${field}#(?<n>\\d+)$`);

/** Column rules every LUNA export shares (LUNA's own export fields). */
const LUNA_COLUMNS: readonly Rule[] = [
  { target: 'recordId', columns: { value: 'ln_RECORDID' } },
  { target: 'media', columns: { value: 'lnexp_MEDIAFILENAME' } },
  {
    target: 'skip',
    columns: { value: 'lnexp_PAGEURL' },
    reason: 'the LUNA page of the record; the ARK resolves to it and is kept',
  },
];

/**
 * VRA Core based (the Dwight Garrigues Lavender Collection): "Work ..." fields describe the
 * photograph, "Image ..." fields the digital image.
 */
export const VRA: LunaSchema = {
  id: 'vra',
  title: 'LUNA VRA Core (Work/Image fields)',
  signature: ['Work Title#1', 'Work Agent Name#1', 'Image Rights#1'],
  workType: 'image',
  rules: [
    ...LUNA_COLUMNS,
    // The same as lnexp_MEDIAFILENAME, except for books (a PDF here, a thumbnail URL there).
    { target: 'media', columns: { value: 'File Name' } },
    { target: 'host', columns: { value: n('Collection Name') } },
    {
      target: 'skip',
      columns: { value: n('Collection Description') },
      reason: "the collection's description, the same on every row: it describes the collection",
    },
    { target: 'note', columns: { value: n('Content Note') }, type: 'content' },
    { target: 'typeOfResource', columns: { value: 'Work Type#1', uri: 'Work Type Refid#1' } },
    {
      target: 'genre',
      columns: {
        value: /^Work Type#(?<n>[2-9]|\d\d+)$/,
        uri: /^Work Type Refid#(?<n>[2-9]|\d\d+)$/,
      },
    },
    { target: 'title', columns: { value: n('Work Title') } },
    { target: 'alternativeTitle', columns: { value: n('Legacy Work Title') } },
    // LUNA exports the first agent's name authority URI as "Work Agent Role Refid#1" and its
    // relator URI as "Work Agent Role Refid#2"; later agents have "Work Agent Name Refid#n".
    {
      target: 'name',
      columns: {
        namePart: 'Work Agent Name#1',
        type: 'Work Agent Name Type#1',
        role: 'Work Agent Role#1',
        uri: 'Work Agent Role Refid#1',
        roleUri: 'Work Agent Role Refid#2',
      },
    },
    {
      target: 'name',
      columns: {
        namePart: /^Work Agent Name#(?<n>[2-9]|\d\d+)$/,
        type: /^Work Agent Name Type#(?<n>[2-9]|\d\d+)$/,
        role: /^Work Agent Role#(?<n>[2-9]|\d\d+)$/,
        uri: /^Work Agent Name Refid#(?<n>[2-9]|\d\d+)$/,
      },
    },
    { target: 'dateCreated', columns: { value: n('Work Date') } },
    {
      target: 'subject',
      kind: 'topic',
      columns: {
        value: /^Subject Term (?<k>\d+)#(?<n>\d+)$/,
        uri: /^Subject Refid (?<k>\d+)#(?<n>\d+)$/,
      },
    },
    {
      target: 'subject',
      kind: 'geographic',
      columns: { value: n('Location Name'), uri: n('Location Refid') },
    },
    { target: 'subject', kind: 'geographic', columns: { value: n('Legacy Location Name') } },
    { target: 'physicalLocation', columns: { value: n('Repository Location Name') } },
    { target: 'shelfLocator', columns: { value: n('Repository Location Refid') } },
    { target: 'form', columns: { value: n('Material'), uri: n('Material Refid') } },
    { target: 'form', columns: { value: n('Technique'), uri: n('Technique Refid') } },
    { target: 'inscription', columns: { value: n('Inscription Text') } },
    { target: 'abstract', columns: { value: n('Work Description') } },
    {
      target: 'relationNote',
      columns: { identifier: n('Relation'), type: n('Relation Type'), url: n('Relation Relids') },
    },
    { target: 'rights', columns: { value: n('Image Rights'), uri: n('Image Rights Authority') } },
    { target: 'label', columns: { value: 'Image Title#1' } },
    { target: 'alternativeTitle', columns: { value: /^Image Title#(?<n>[2-9]|\d\d+)$/ } },
    {
      target: 'skip',
      columns: {
        value: n('Image Measurements'),
        type: n('Image Measurements Type'),
        unit: n('Image Measurements Unit'),
      },
      reason: "the size of LUNA's master file; the ingest records the size of the file it receives",
    },
    {
      target: 'technicalNote',
      columns: { agent: n('Image Agent Name'), role: n('Image Agent Role'), date: n('Image Date') },
      labels: { agent: 'Digitized by', role: '', date: 'on' },
    },
    { target: 'mediaType', columns: { value: n('Image Work Type') } },
    { target: 'ark', columns: { value: n('Identifier ARK') } },
  ],
};

/** PBCore based (the Conference on World Affairs audio archive). */
export const PBCORE: LunaSchema = {
  id: 'pbcore',
  title: 'LUNA PBCore (title/contributor/format fields)',
  signature: ['title#1', 'contributor#1', 'formatMediaType#1'],
  workType: 'audio',
  rules: [
    ...LUNA_COLUMNS,
    { target: 'host', columns: { value: 'Collection Name' } },
    { target: 'identifier', type: 'local', stem: true, columns: { value: n('identifier') } },
    // The institution that assigned the identifiers holds the tapes.
    { target: 'physicalLocation', columns: { value: n('identifierSource') } },
    {
      target: 'skip',
      columns: { value: n('formatIdentifierSource') },
      reason: 'the same institution as identifierSource (kept as the physical location)',
    },
    { target: 'ark', columns: { value: n('Identifier ARK') } },
    { target: 'title', columns: { value: n('title') } },
    {
      target: 'skip',
      columns: { value: n('titleType') },
      reason: 'PBCore title type of the primary title ("Program" on every row)',
    },
    { target: 'note', type: 'series', columns: { value: n('titleSeries') } },
    {
      target: 'subject',
      kind: 'topic',
      columns: { value: n('subject'), uri: n('subjectAuthorityUsed') },
    },
    { target: 'description', columns: { value: n('description'), type: n('descriptionType') } },
    { target: 'genre', columns: { value: n('genre'), uri: n('genreAuthorityUsed') } },
    { target: 'subject', kind: 'temporal', columns: { value: n('coverageTemporal') } },
    { target: 'place', columns: { value: n('coverageSpatial') } },
    { target: 'name', columns: { namePart: n('contributor'), role: n('contributorRole') } },
    {
      target: 'publisher',
      columns: { value: n('publisher'), role: n('publisherRole') },
    },
    { target: 'rights', columns: { value: n('rightsSummary') } },
    { target: 'dateCreated', columns: { value: n('dateCreated') } },
    { target: 'form', columns: { value: n('formatPhysical') } },
    { target: 'mediaType', columns: { value: n('formatDigital') } },
    { target: 'shelfLocator', columns: { value: n('formatLocation') } },
    { target: 'typeOfResource', columns: { value: n('formatMediaType') } },
    { target: 'extent', columns: { value: n('formatDuration') } },
    {
      target: 'technicalNote',
      columns: {
        generation: n('formatGenerations'),
        standard: n('formatStandard'),
        encoding: n('formatEncoding'),
        start: n('formatTimeStart'),
        dataRate: n('formatDataRate'),
        bitDepth: n('formatBitDepth'),
        samplingRate: n('formatSamplingRate'),
        tracks: n('formatTracks'),
        channels: n('formatChannelConfiguration'),
      },
      labels: {
        generation: 'Generation:',
        standard: 'standard:',
        encoding: 'encoding:',
        start: 'recording started at',
        dataRate: 'data rate:',
        bitDepth: 'bit depth:',
        samplingRate: 'sampling rate:',
        tracks: 'tracks:',
        channels: 'channels:',
      },
    },
    { target: 'language', columns: { value: n('language') } },
    { target: 'annotation', columns: { value: n('annotation') } },
  ],
};

/** MODS based (Soundscapes of the People). */
export const MODS: LunaSchema = {
  id: 'mods',
  title: 'LUNA MODS (Title/Name/Name Role Term Text fields)',
  signature: ['Title#1', 'Name#1', 'Name Role Term Text#1'],
  workType: 'video',
  rules: [
    ...LUNA_COLUMNS,
    { target: 'host', columns: { value: 'Collection Name' } },
    { target: 'title', columns: { value: n('Title') } },
    {
      target: 'skip',
      columns: { value: n('Title Type') },
      reason: 'MODS has no "devised" title type; the devised title is the primary title',
    },
    {
      target: 'name',
      columns: { namePart: n('Name'), role: n('Name Role Term Text'), uri: n('Name URI') },
    },
    {
      target: 'typeOfResource',
      columns: { value: n('Resource Type'), uri: n('Resource Type URI') },
    },
    { target: 'genre', columns: { value: n('Genre'), uri: n('Genre URI') } },
    { target: 'dateCreated', columns: { value: n('Date Created') } },
    {
      target: 'skip',
      columns: { value: n('Date Captured') },
      reason: 'the year of Date Created again; the profile has no dateCaptured',
    },
    {
      target: 'language',
      columns: {
        value: n('Language Term'),
        uri: n('Language Term URI'),
        code: n('Language Term Type'),
      },
    },
    { target: 'extent', columns: { value: n('Extent') } },
    { target: 'physicalNote', columns: { value: n('Physical Description Note') } },
    { target: 'abstract', columns: { value: n('Abstract') } },
    { target: 'note', columns: { value: n('Note'), type: n('Note Type') } },
    {
      target: 'subject',
      kind: 'topic',
      columns: { value: n('Subject Topic'), uri: n('Subject Topic URI') },
    },
    {
      target: 'subject',
      kind: 'name',
      columns: { value: n('Subject Name'), uri: n('Subject Name URI') },
    },
    {
      target: 'subject',
      kind: 'geographic',
      columns: { value: n('Subject Geographic'), uri: n('Subject Geographic URI') },
    },
    // The profile's subjects are topics, places, times and names: a work (title) or genre
    // as subject is kept as a topic.
    {
      target: 'subject',
      kind: 'topic',
      columns: { value: n('Subject Title'), uri: n('Subject Title URI') },
    },
    {
      target: 'subject',
      kind: 'topic',
      columns: { value: n('Subject Genre'), uri: n('Subject Genre URI') },
    },
    { target: 'identifier', type: 'local', stem: true, columns: { value: n('Identifier') } },
    { target: 'ark', columns: { value: n('Identifier ARK') } },
    { target: 'physicalLocation', columns: { value: n('Physical Location') } },
    {
      target: 'relationNote',
      columns: {
        title: n('Related Item'),
        type: n('Related Item Type'),
        identifier: n('Related Item Identifier'),
        url: n('Related Item Location'),
      },
    },
    {
      target: 'mediaType',
      columns: { value: n('Internet Media Type'), uri: n('Internet Media Type URI') },
    },
    { target: 'digitalOrigin', columns: { value: n('Digital Origin') } },
    { target: 'rights', columns: { value: n('Access Condition'), uri: n('Access Condition URI') } },
  ],
};

export const SCHEMAS: readonly LunaSchema[] = [VRA, PBCORE, MODS];

/** The schema whose signature headers an export has. */
export function detectSchema(headers: readonly string[]): LunaSchema | undefined {
  const present = new Set(headers);
  return SCHEMAS.find((schema) => schema.signature.every((header) => present.has(header)));
}
