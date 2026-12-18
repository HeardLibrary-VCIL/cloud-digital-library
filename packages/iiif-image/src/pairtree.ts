/**
 * Pairtree keys for file-set objects in S3 (ADR 0015).
 *
 * A file set's objects live under a four-level pairtree built from the first eight hex digits
 * of its UUID, followed by the full UUID:
 *
 *   pyramids/6b/dd/9d/3a/6bdd9d3a-6507-41f9-84b2-71d49713cf6f.tif
 *
 * The IIIF image identifier is the file set id, so the IIIF Lambda can resolve a request to a
 * key without a database lookup. Anything that is not a canonical (lowercase, hyphenated) UUID
 * is rejected, which also rules out path traversal and key injection through the identifier.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Key prefix of pyramid TIFFs (the IIIF image source) in the derivatives bucket. */
export const PYRAMID_PREFIX = 'pyramids/';

/** Key prefix of preservation masters in the masters bucket (ingest, ADR 0025). */
export const MASTER_PREFIX = 'masters/';

export function isFileSetId(id: string): boolean {
  return UUID.test(id);
}

/** `6bdd9d3a-...` → `6b/dd/9d/3a/6bdd9d3a-...`; throws for anything but a canonical UUID. */
export function pairtreePath(id: string): string {
  if (!isFileSetId(id)) {
    throw new RangeError(`Not a canonical lowercase UUID: ${JSON.stringify(id)}`);
  }
  const pairs = id.slice(0, 8).match(/../g) ?? [];
  return [...pairs, id].join('/');
}

/** S3 key of a file set's pyramid TIFF in the derivatives bucket. */
export function pyramidKey(fileSetId: string): string {
  return `${PYRAMID_PREFIX}${pairtreePath(fileSetId)}.tif`;
}

/**
 * S3 key of a file set's master in the masters bucket: the pairtree plus the uploaded file's
 * extension (lowercased; dropped unless it is 1-8 letters or digits), e.g.
 * `masters/6b/dd/9d/3a/6bdd9d3a-....tif`.
 */
export function masterKey(fileSetId: string, filename: string): string {
  const extension = /\.([A-Za-z0-9]{1,8})$/.exec(filename)?.[1]?.toLowerCase();
  return `${MASTER_PREFIX}${pairtreePath(fileSetId)}${extension !== undefined ? `.${extension}` : ''}`;
}

/**
 * Key prefix of streams, caption tracks and download copies in the media bucket, which
 * CloudFront serves at the same path (`/media/*`, ADR 0032).
 */
export const MEDIA_PREFIX = 'media/';

/** A file set's folder in the media bucket: `media/6b/dd/9d/3a/6bdd9d3a-.../`. */
export function mediaPrefix(fileSetId: string): string {
  return `${MEDIA_PREFIX}${pairtreePath(fileSetId)}/`;
}

/** Where a video's or audio file's HLS playlists and segments go (`index.m3u8` and its renditions). */
export function hlsPrefix(fileSetId: string): string {
  return `${mediaPrefix(fileSetId)}hls/`;
}

/** BCP 47 language tags as caption file names may hold them: `en`, `es-419`, `zh-Hant`. */
const LANGUAGE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

/** Whether `tag` has the shape of a BCP 47 language tag (what `captionsKey` accepts). */
export function isLanguageTag(tag: string): boolean {
  return LANGUAGE.test(tag);
}

/** A caption track of a file set in the media bucket: `media/<pt>/captions/<language>.vtt`. */
export function captionsKey(fileSetId: string, language: string): string {
  if (!isLanguageTag(language)) {
    throw new RangeError(`Not a language tag: ${JSON.stringify(language)}`);
  }
  return `${mediaPrefix(fileSetId)}captions/${language}.vtt`;
}

/**
 * The download copy of a file set's original (a PDF) in the media bucket, named for people who
 * save it: `media/<pt>/<name>.<extension>`, the name reduced to letters, digits, `.`, `_` and
 * `-` (anything else becomes `_`), e.g. the file accession number.
 */
export function downloadKey(fileSetId: string, name: string, extension: string): string {
  const safe = name
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120);
  if (safe === '' || !/^[a-z0-9]{1,8}$/.test(extension)) {
    throw new RangeError(`Not a download name: ${JSON.stringify(`${name}.${extension}`)}`);
  }
  return `${mediaPrefix(fileSetId)}${safe}.${extension}`;
}

/** Key prefix of intermediate files in the derivatives bucket (private). */
export const WORK_PREFIX = 'work/';

/** MediaConvert's frame captures of a video in the derivatives bucket (private; posters come from them). */
export function framesPrefix(fileSetId: string): string {
  return `${WORK_PREFIX}${pairtreePath(fileSetId)}/frames/`;
}

/** Key prefix of Amazon Transcribe's output (JSON and VTT) in the derivatives bucket (private; S2). */
export const TRANSCRIPT_PREFIX = 'transcripts/';

/** A file set's folder of Transcribe output in the derivatives bucket: one JSON and VTT per job. */
export function transcriptPrefix(fileSetId: string): string {
  return `${TRANSCRIPT_PREFIX}${pairtreePath(fileSetId)}/`;
}

/** Key prefix of raw page-text responses in the derivatives bucket (private; S16e). */
export const TEXT_PREFIX = 'text/';

/** A file set's folder of raw page-text responses in the derivatives bucket. */
export function textPrefix(fileSetId: string): string {
  return `${TEXT_PREFIX}${pairtreePath(fileSetId)}/`;
}

/** The raw text-detection response of a PDF's page (1-based) in the derivatives bucket (private). */
export function textKey(fileSetId: string, page: number): string {
  if (!Number.isInteger(page) || page < 1) throw new RangeError(`Not a page number: ${page}`);
  return `${textPrefix(fileSetId)}p${String(page).padStart(4, '0')}.json`;
}
