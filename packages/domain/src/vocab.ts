/**
 * Controlled values used by the CU MODS profile. These are facts taken from the MODS 3.8
 * schema and guidelines, rightsstatements.org and id.loc.gov, not copied code.
 */

export const MODS_NAMESPACE = 'http://www.loc.gov/mods/v3';
export const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
export const XSI_NAMESPACE = 'http://www.w3.org/2001/XMLSchema-instance';
export const MODS_VERSION = '3.8';
export const MODS_SCHEMA_LOCATION = 'https://www.loc.gov/standards/mods/v3/mods-3-8.xsd';

/** MARC relators (https://id.loc.gov/vocabulary/relators): code -> URI. */
export const RELATOR_AUTHORITY = 'marcrelator';
export const RELATOR_AUTHORITY_URI = 'http://id.loc.gov/vocabulary/relators';
export function relatorUri(code: string): string {
  return `${RELATOR_AUTHORITY_URI}/${code}`;
}

/** ISO 639-2 bibliographic language codes, the MODS `languageTerm` authority we use. */
export const LANGUAGE_AUTHORITY = 'iso639-2b';

/** MODS User Guidelines, typeOfResource values (MODS 3.8 no longer enumerates them in the XSD). */
export const TYPE_OF_RESOURCE = [
  'text',
  'cartographic',
  'notated music',
  'sound recording',
  'sound recording-musical',
  'sound recording-nonmusical',
  'still image',
  'moving image',
  'three dimensional object',
  'software, multimedia',
  'mixed material',
] as const;

/** `digitalOriginDefinition` in the MODS 3.8 XSD. */
export const DIGITAL_ORIGIN = [
  'born digital',
  'reformatted digital',
  'digitized microfilm',
  'digitized other analog',
] as const;

export const TITLE_TYPES = ['abbreviated', 'translated', 'alternative', 'uniform'] as const;
export const NAME_TYPES = ['personal', 'corporate', 'conference', 'family'] as const;
export const SUBJECT_KINDS = ['topic', 'geographic', 'temporal', 'name'] as const;
export const ACCESS_CONDITION_TYPES = ['use and reproduction', 'restriction on access'] as const;
/** `url/@access` in the MODS 3.8 XSD. */
export const URL_ACCESS = ['preview', 'raw object', 'object in context'] as const;
/** `url/@usage`: MODS 3.8 deprecates "primary display"; the parser maps it to "primary". */
export const URL_USAGE = ['primary'] as const;
export const RELATED_ITEM_TYPES = ['host'] as const;

/** The twelve rightsstatements.org statements (https://rightsstatements.org/page/1.0/). */
export const RIGHTS_STATEMENT_IDS = [
  'InC',
  'InC-OW-EU',
  'InC-EDU',
  'InC-NC',
  'InC-RUU',
  'NoC-CR',
  'NoC-NC',
  'NoC-OKLR',
  'NoC-US',
  'CNE',
  'UND',
  'NKC',
] as const;

export const RIGHTS_STATEMENT_URIS: readonly string[] = RIGHTS_STATEMENT_IDS.map(
  (id) => `http://rightsstatements.org/vocab/${id}/1.0/`,
);

const CREATIVE_COMMONS =
  /^https?:\/\/creativecommons\.org\/(licenses\/(by|by-sa|by-nd|by-nc|by-nc-sa|by-nc-nd)\/[0-9.]+|publicdomain\/(zero\/1\.0|mark\/1\.0))\/$/;

/** A rights URI accepted for `accessCondition[type="use and reproduction"]`. */
export function isRightsUri(uri: string): boolean {
  return RIGHTS_STATEMENT_URIS.includes(uri) || CREATIVE_COMMONS.test(uri);
}
