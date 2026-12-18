import type {
  IiifAvCanvasSource,
  IiifCollectionMember,
  IiifCollectionSource,
  IiifImage,
  IiifImageCanvasSource,
  IiifManifestSource,
} from '@cdl/db';
import { PUBLIC_BASE_PATH } from '../openapi.js';
import {
  english,
  languageName,
  manifestMetadata,
  none,
  requiredStatementOf,
  rightsOf,
} from './metadata.js';
import {
  HLS_FORMAT,
  PRESENTATION_CONTEXT,
  type AnnotationPage,
  type CaptionPage,
  type Canvas,
  type Collection,
  type ImageResource,
  type Manifest,
  type Rendering,
  type PlaceholderCanvas,
} from './schemas.js';

/**
 * Builds IIIF Presentation 3 manifests and collections as plain JSON (ADR 0022). Every id is
 * absolute on `origin`, the public origin the request came through (CloudFront's host, see
 * `publicOrigin`), so manifests, canvases and image services all point at the same edge.
 */

/** Where the Image API 3.0 service lives on the public origin (Edge stack, ADR 0014). */
export const IMAGE_SERVICE_PATH = '/iiif/3';

/** Longest side of thumbnails, in pixels. */
export const THUMBNAIL_SIZE = 300;

export function manifestUrl(origin: string, workId: string): string {
  return `${origin}${PUBLIC_BASE_PATH}/iiif/manifests/${workId}`;
}

export function collectionUrl(origin: string, collectionId: string): string {
  return `${origin}${PUBLIC_BASE_PATH}/iiif/collections/${collectionId}`;
}

export function imageServiceUrl(origin: string, fileSetId: string): string {
  return `${origin}${IMAGE_SERVICE_PATH}/${fileSetId}`;
}

function service(origin: string, image: IiifImage) {
  return [
    {
      id: imageServiceUrl(origin, image.id),
      type: 'ImageService3' as const,
      profile: 'level2' as const,
    },
  ];
}

/**
 * A thumbnail at most 300 px on its longer side, never upscaled: `max` for an image that fits,
 * `!300,300` when both sides are at least 300 px, otherwise the long side (`300,` or `,300`).
 * iiif-processor 8 refuses `!300,300` with 400 when either side is shorter than 300 px; our
 * image service now works around that (ADR 0047), but the manifest names a size it accepts.
 */
export function thumbnail(origin: string, image: IiifImage): ImageResource {
  return {
    id: `${imageServiceUrl(origin, image.id)}/full/${thumbnailSize(image)}/0/default.jpg`,
    type: 'Image',
    format: 'image/jpeg',
    service: service(origin, image),
  };
}

function thumbnailSize({ width, height }: IiifImage): string {
  const box = THUMBNAIL_SIZE;
  if (width <= box && height <= box) return 'max';
  if (width >= box && height >= box) return `!${box},${box}`;
  return width >= height ? `${box},` : `,${box}`;
}

/** Where the edge serves a media-bucket key (`/media/*`, ADR 0032). */
export function mediaUrl(origin: string, key: string): string {
  return `${origin}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/** An annotation page painting `image` on canvas `canvasId`. */
function imagePage(origin: string, canvasId: string, image: IiifImage): AnnotationPage {
  const page = `${canvasId}/page`;
  return {
    id: page,
    type: 'AnnotationPage',
    items: [
      {
        id: `${page}/image`,
        type: 'Annotation',
        motivation: 'painting',
        body: {
          id: `${imageServiceUrl(origin, image.id)}/full/max/0/default.jpg`,
          type: 'Image',
          format: 'image/jpeg',
          width: image.width,
          height: image.height,
          service: service(origin, image),
        },
        target: canvasId,
      },
    ],
  };
}

function imageCanvas(
  origin: string,
  manifestId: string,
  image: IiifImageCanvasSource,
  index: number,
): Canvas {
  const id = `${manifestId}/canvas/${image.id}`;
  return {
    id,
    type: 'Canvas',
    label: none([image.label ?? String(index + 1)]),
    width: image.width,
    height: image.height,
    thumbnail: [thumbnail(origin, image)],
    items: [imagePage(origin, id, image)],
  };
}

/** A video's poster as the canvas a viewer shows before it plays (Presentation 3 §3.4). */
function placeholderCanvas(origin: string, canvasId: string, poster: IiifImage): PlaceholderCanvas {
  const id = `${canvasId}/placeholder`;
  return {
    id,
    type: 'Canvas',
    width: poster.width,
    height: poster.height,
    items: [imagePage(origin, id, poster)],
  };
}

/** A stream's caption tracks as `supplementing` annotations of WebVTT files. */
function captionPage(origin: string, canvasId: string, av: IiifAvCanvasSource): CaptionPage[] {
  if (av.captions.length === 0) return [];
  const page = `${canvasId}/captions`;
  return [
    {
      id: page,
      type: 'AnnotationPage',
      items: av.captions.map((track) => ({
        id: `${page}/${track.language}`,
        type: 'Annotation',
        motivation: 'supplementing',
        body: {
          id: mediaUrl(origin, track.key),
          type: 'Text',
          format: 'text/vtt',
          language: track.language,
          label: english(`Captions (${languageName(track.language)})`),
        },
        target: canvasId,
      })),
    },
  ];
}

/**
 * A video or audio canvas (ADR 0035): its running time (and a video's frame size) painted with
 * the HLS stream, the poster as thumbnail and placeholder, and the caption tracks.
 */
function avCanvas(
  origin: string,
  manifestId: string,
  av: IiifAvCanvasSource,
  index: number,
): Canvas {
  const id = `${manifestId}/canvas/${av.id}`;
  const page = `${id}/page`;
  const duration = av.durationMs / 1000;
  const size =
    av.kind === 'video' && av.width !== null && av.height !== null
      ? { width: av.width, height: av.height }
      : {};
  const captions = captionPage(origin, id, av);
  return {
    id,
    type: 'Canvas',
    label: none([av.label ?? String(index + 1)]),
    ...size,
    duration,
    ...(av.poster !== null
      ? {
          thumbnail: [thumbnail(origin, av.poster)],
          placeholderCanvas: placeholderCanvas(origin, id, av.poster),
        }
      : {}),
    items: [
      {
        id: page,
        type: 'AnnotationPage',
        items: [
          {
            id: `${page}/${av.kind}`,
            type: 'Annotation',
            motivation: 'painting',
            body: {
              id: mediaUrl(origin, av.stream),
              type: av.kind === 'video' ? 'Video' : 'Sound',
              format: HLS_FORMAT,
              ...size,
              duration,
            },
            target: id,
          },
        ],
      },
    ],
    ...(captions.length > 0 ? { annotations: captions } : {}),
  };
}

/** The download copies of the work's PDFs: `PDF`, or `PDF: <label>` when there are several. */
function renderings(origin: string, source: IiifManifestSource): Rendering[] {
  const several = source.renderings.length > 1;
  return source.renderings.map((pdf) => ({
    id: mediaUrl(origin, pdf.key),
    type: 'Text',
    label: english(several ? `PDF: ${pdf.label}` : 'PDF'),
    format: 'application/pdf',
  }));
}

/** The work's behavior; documents read as books (`paged`) unless the record says otherwise. */
function behaviorOf(source: IiifManifestSource): IiifManifestSource['behavior'] {
  return source.behavior ?? (source.workType === 'document' ? 'paged' : null);
}

function canvas(
  origin: string,
  manifestId: string,
  source: IiifManifestSource['canvases'][number],
  index: number,
): Canvas {
  switch (source.kind) {
    case 'video':
    case 'audio':
      return avCanvas(origin, manifestId, source, index);
    default:
      return imageCanvas(origin, manifestId, source, index);
  }
}

/** `navDate`: the first year the record's dates cover, as a UTC instant. */
function navDate(yearStart: number | null): string | undefined {
  if (yearStart === null) return undefined;
  return `${String(yearStart).padStart(4, '0')}-01-01T00:00:00Z`;
}

export function buildManifest(origin: string, source: IiifManifestSource): Manifest {
  const id = manifestUrl(origin, source.id);
  if (source.canvases.length === 0) throw new Error(`work ${source.id} has no canvases`);
  const abstracts = source.mods.abstract ?? [];
  const rights = rightsOf(source.mods);
  const requiredStatement = requiredStatementOf(source.mods, source.rightsLabels);
  const date = navDate(source.yearStart);
  const behavior = behaviorOf(source);
  const pdfs = renderings(origin, source);
  return {
    '@context': PRESENTATION_CONTEXT,
    id,
    type: 'Manifest',
    label: none([source.title ?? source.accessionNumber]),
    ...(abstracts.length > 0 ? { summary: none(abstracts) } : {}),
    metadata: manifestMetadata(source),
    ...(requiredStatement !== undefined ? { requiredStatement } : {}),
    ...(rights !== undefined ? { rights } : {}),
    ...(date !== undefined ? { navDate: date } : {}),
    ...(behavior !== null ? { behavior: [behavior] } : {}),
    ...(source.thumbnail !== null ? { thumbnail: [thumbnail(origin, source.thumbnail)] } : {}),
    seeAlso: [
      {
        id: `${origin}${PUBLIC_BASE_PATH}/works/${source.id}`,
        type: 'Dataset',
        format: 'application/json',
        label: english('Work record (Cloud Digital Library Public API)'),
      },
    ],
    ...(source.collections.length > 0
      ? {
          partOf: source.collections.map((collection) => ({
            id: collectionUrl(origin, collection.id),
            type: 'Collection' as const,
            label: none([collection.title]),
          })),
        }
      : {}),
    ...(pdfs.length > 0 ? { rendering: pdfs } : {}),
    items: source.canvases.map((item, index) => canvas(origin, id, item, index)),
  };
}

export function buildCollection(
  origin: string,
  source: IiifCollectionSource,
  members: readonly IiifCollectionMember[],
): Collection {
  return {
    '@context': PRESENTATION_CONTEXT,
    id: collectionUrl(origin, source.id),
    type: 'Collection',
    label: none([source.title]),
    ...(source.description !== null ? { summary: none([source.description]) } : {}),
    ...(source.thumbnail !== null ? { thumbnail: [thumbnail(origin, source.thumbnail)] } : {}),
    seeAlso: [
      {
        id: `${origin}${PUBLIC_BASE_PATH}/collections/${source.id}`,
        type: 'Dataset',
        format: 'application/json',
        label: english('Collection record (Cloud Digital Library Public API)'),
      },
    ],
    items: members.map((member) => ({
      id: manifestUrl(origin, member.id),
      type: 'Manifest',
      label: none([member.title ?? member.id]),
      ...(member.thumbnail !== null ? { thumbnail: [thumbnail(origin, member.thumbnail)] } : {}),
    })),
  };
}
