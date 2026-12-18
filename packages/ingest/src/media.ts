import { WORK_TYPES, type FileSetRole, type MediaKind, type WorkType } from '@cdl/db';
import { INGEST_ENV } from './layout.js';
import type { SniffedType } from './mime.js';

/**
 * Media kinds and what each work type accepts (S16, ADR 0032). The sniffed media type of a file
 * (`sniffMime`) decides both: the validator's MIME-per-role rule checks an access (A) file
 * against its work type's list, and finalize records the file's kind. Which work types a stage
 * ingests is a deployment setting, so code for a new type can ship before the stage takes it.
 */

/**
 * Media types an access (A) file of each work type may have, recognised from the content (never
 * the extension): for images what the pyramid step reads (sharp, and OpenJPEG for JPEG 2000
 * files and codestreams, S16h), for video and audio the containers MediaConvert transcodes, as
 * `file-type` names them.
 */
export const ACCESS_TYPES: Readonly<Record<WorkType, readonly string[]>> = {
  image: [
    'image/tiff',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/avif',
    'image/jp2',
    'image/jpx',
    'image/j2c',
  ],
  video: [
    'video/mp4',
    'video/x-m4v',
    'video/quicktime',
    'video/matroska',
    'video/mpeg',
    'video/MP1S',
    'video/MP2P',
    'video/mp2t',
    'video/vnd.avi',
  ],
  audio: ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/x-m4a', 'audio/flac', 'audio/aiff'],
  document: ['application/pdf'],
};

/** `ACCESS_TYPES` as catalogers read them, for messages. */
const ACCESS_TYPE_NAMES: Readonly<Record<WorkType, string>> = {
  image: 'TIFF, JPEG, PNG, WebP, GIF, AVIF or JPEG 2000',
  video: 'MP4, QuickTime, Matroska, MPEG or AVI',
  audio: 'WAV, MP3, AAC (MP4), FLAC or AIFF',
  document: 'PDF',
};

const PRESERVATION_ONLY = (copy: string) =>
  `keep it as a preservation (P) file and add a ${copy} access copy`;
const CAMERA_RAW = PRESERVATION_ONLY('TIFF or JPEG');

/**
 * Image formats an access file may not have, with what to do instead (S16h, ADR 0037): HEIC and
 * camera raw stay preservation files (ADR 0037 explains why), the rest are converted first.
 */
const REFUSED_IMAGE_FORMATS: Readonly<Record<string, { name: string; advice: string }>> = {
  'image/heic': { name: 'HEIC', advice: PRESERVATION_ONLY('JPEG or TIFF') },
  'image/heic-sequence': { name: 'HEIC', advice: PRESERVATION_ONLY('JPEG or TIFF') },
  'image/heif': { name: 'HEIF', advice: PRESERVATION_ONLY('JPEG or TIFF') },
  'image/heif-sequence': { name: 'HEIF', advice: PRESERVATION_ONLY('JPEG or TIFF') },
  'image/x-adobe-dng': { name: 'DNG camera raw', advice: CAMERA_RAW },
  'image/x-canon-cr2': { name: 'Canon CR2 camera raw', advice: CAMERA_RAW },
  'image/x-canon-cr3': { name: 'Canon CR3 camera raw', advice: CAMERA_RAW },
  'image/x-nikon-nef': { name: 'Nikon NEF camera raw', advice: CAMERA_RAW },
  'image/x-sony-arw': { name: 'Sony ARW camera raw', advice: CAMERA_RAW },
  'image/x-olympus-orf': { name: 'Olympus ORF camera raw', advice: CAMERA_RAW },
  'image/x-panasonic-rw2': { name: 'Panasonic RW2 camera raw', advice: CAMERA_RAW },
  'image/x-fujifilm-raf': { name: 'Fujifilm RAF camera raw', advice: CAMERA_RAW },
  'image/jxl': { name: 'JPEG XL', advice: 'it is not supported yet: convert it to TIFF or JPEG' },
  'image/jpm': { name: 'JPEG 2000 compound (JPM)', advice: 'convert it to JP2 or TIFF' },
  'image/mj2': { name: 'Motion JPEG 2000', advice: 'it is video, not an image' },
  'image/bmp': { name: 'BMP', advice: 'convert it to PNG or TIFF' },
  'image/vnd.adobe.photoshop': { name: 'Photoshop (PSD)', advice: 'export it as TIFF' },
  'image/svg+xml': {
    name: 'SVG',
    advice: 'an SVG cannot be an access image (it can carry scripts): export it as PNG',
  },
};

/** The work type whose access files may have media type `mime`, other than `workType`. */
function workTypeTaking(mime: string, workType: WorkType): WorkType | undefined {
  return WORK_TYPES.find((type) => type !== workType && ACCESS_TYPES[type].includes(mime));
}

/** A work type with its indefinite article, for messages: `an image`, `a video`. */
export const withArticle = (workType: WorkType) =>
  `${workType === 'image' || workType === 'audio' ? 'an' : 'a'} ${workType}`;

/** What a file of media type `mime` holds; finalize records it on the file set. */
export function mediaKindOf(mime: string): MediaKind {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  return 'other';
}

/** Whether access files of `workType` works are streamed (video and audio, S16b). */
export function isAvWorkType(workType: WorkType): workType is 'video' | 'audio' {
  return workType === 'video' || workType === 'audio';
}

/** Work types ingested when the stage names none: the ones processing fully supports. */
export const DEFAULT_INGESTIBLE_WORK_TYPES: readonly WorkType[] = ['image'];

/**
 * The work types of a comma-separated list such as `image,document` (the value of
 * `CDL_INGESTIBLE_WORK_TYPES`); `DEFAULT_INGESTIBLE_WORK_TYPES` when it is unset or empty.
 * Throws on a name that is not a work type, so a typo fails the function, not every batch.
 */
export function ingestibleWorkTypes(value: string | undefined): readonly WorkType[] {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (names.length === 0) return DEFAULT_INGESTIBLE_WORK_TYPES;
  const unknown = names.filter((name) => !(WORK_TYPES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `${INGEST_ENV.ingestibleWorkTypes}: ${unknown.join(', ')} is not a work type (${WORK_TYPES.join(', ')})`,
    );
  }
  return WORK_TYPES.filter((type) => names.includes(type));
}

/**
 * Why a file of `type` may not have `role` in a work of `workType`, or `undefined` if it may.
 * Preservation (P) files may be of any type; access (A) files must be something the work's
 * viewer can show, recognised from their content.
 */
export function mimeRoleProblem(
  type: SniffedType,
  role: FileSetRole,
  workType: WorkType,
): string | undefined {
  if (role === 'P') return undefined;
  if (type.source === 'content' && ACCESS_TYPES[workType].includes(type.mime)) return undefined;
  const expected = `an access (A) file of ${withArticle(workType)} work must be ${ACCESS_TYPE_NAMES[workType]}`;
  const refused = workType === 'image' ? REFUSED_IMAGE_FORMATS[type.mime] : undefined;
  // SVG is text: only its extension names it.
  if (refused !== undefined && (type.source === 'content' || type.mime === 'image/svg+xml')) {
    return `${expected}, but it is ${refused.name} (${type.mime}): ${refused.advice}`;
  }
  if (type.source !== 'content') {
    return `${expected}, but its content is not recognised (${type.mime} by ${type.source === 'extension' ? 'extension' : 'default'})`;
  }
  const other = workTypeTaking(type.mime, workType);
  return other !== undefined
    ? `${expected}, but its content is ${type.mime}, which is an access file of ${withArticle(other)} work: check the work type`
    : `${expected}, but its content is ${type.mime}`;
}
