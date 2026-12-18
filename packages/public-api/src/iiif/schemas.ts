import { z } from '@hono/zod-openapi';
import { WORK_BEHAVIORS } from '@cdl/db';

/**
 * The IIIF Presentation 3 resources the Public API emits (ADR 0022), as zod: the builders are
 * typed by these schemas and `openapi/public.json` documents them. They describe what this API
 * produces, a subset of the specification (https://iiif.io/api/presentation/3.0/); conformance
 * is checked by the official presentation validator in the integration tests.
 */

export const PRESENTATION_CONTEXT = 'http://iiif.io/api/presentation/3/context.json';

/** `Content-Type` of manifests and collections (Presentation 3 §6, "Responses"). */
export const PRESENTATION_CONTENT_TYPE = `application/ld+json;profile="${PRESENTATION_CONTEXT}"`;

const Id = z.url();

export const LanguageMap = z
  .record(z.string(), z.array(z.string()).min(1))
  .openapi('IiifLanguageMap', {
    description:
      'Language map: BCP 47 tag (or `none`) → values. Values that would read as HTML are ' +
      'escaped and wrapped in `<span>`.',
    example: { none: ['Flatirons from Chautauqua Park'] },
  });

export const MetadataEntry = z
  .object({ label: LanguageMap, value: LanguageMap })
  .openapi('IiifMetadataEntry');

export const ImageService = z
  .object({
    id: Id.openapi({ description: 'Base URI of the IIIF Image API 3.0 service' }),
    type: z.literal('ImageService3'),
    profile: z.literal('level2'),
  })
  .openapi('IiifImageService');

export const ImageResource = z
  .object({
    id: Id,
    type: z.literal('Image'),
    format: z.literal('image/jpeg'),
    width: z.int().min(1).optional(),
    height: z.int().min(1).optional(),
    service: z.array(ImageService).length(1),
  })
  .openapi('IiifImage');

/** Media type of HLS playlists (IANA-registered; readers also accept `application/x-mpegurl`). */
export const HLS_FORMAT = 'application/vnd.apple.mpegurl';

export const AvResource = z
  .object({
    id: Id.openapi({ description: 'The HLS main playlist, served from `/media/...` (ADR 0032)' }),
    type: z.enum(['Video', 'Sound']),
    format: z.literal(HLS_FORMAT),
    width: z.int().min(1).optional(),
    height: z.int().min(1).optional(),
    duration: z.number().positive().openapi({ description: 'Running time in seconds' }),
  })
  .openapi('IiifAvResource', { description: 'A video or audio stream (HLS)' });

export const Annotation = z
  .object({
    id: Id,
    type: z.literal('Annotation'),
    motivation: z.literal('painting'),
    body: z.union([ImageResource, AvResource]),
    target: Id,
  })
  .openapi('IiifAnnotation');

export const AnnotationPage = z
  .object({ id: Id, type: z.literal('AnnotationPage'), items: z.array(Annotation).length(1) })
  .openapi('IiifAnnotationPage');

export const CaptionResource = z
  .object({
    id: Id.openapi({ description: 'The WebVTT file, served from `/media/...` (ADR 0032)' }),
    type: z.literal('Text'),
    format: z.literal('text/vtt'),
    language: z.string().openapi({ description: 'BCP 47 language tag', example: 'en' }),
    label: LanguageMap,
  })
  .openapi('IiifCaptionResource', { description: 'A caption track (WebVTT)' });

export const CaptionAnnotation = z
  .object({
    id: Id,
    type: z.literal('Annotation'),
    motivation: z.literal('supplementing'),
    body: CaptionResource,
    target: Id,
  })
  .openapi('IiifCaptionAnnotation');

export const CaptionPage = z
  .object({
    id: Id,
    type: z.literal('AnnotationPage'),
    items: z.array(CaptionAnnotation).min(1),
  })
  .openapi('IiifCaptionPage', { description: "A stream's caption tracks, one per language" });

export const PlaceholderCanvas = z
  .object({
    id: Id,
    type: z.literal('Canvas'),
    width: z.int().min(1),
    height: z.int().min(1),
    items: z.array(AnnotationPage).length(1),
  })
  .openapi('IiifPlaceholderCanvas', {
    description: "What to show before a video plays: its poster frame (the file set's image)",
  });

export const Canvas = z
  .object({
    id: Id,
    type: z.literal('Canvas'),
    label: LanguageMap,
    width: z.int().min(1).optional().openapi({ description: 'Absent for audio' }),
    height: z.int().min(1).optional().openapi({ description: 'Absent for audio' }),
    duration: z
      .number()
      .positive()
      .optional()
      .openapi({ description: 'Running time in seconds, for video and audio' }),
    thumbnail: z.array(ImageResource).length(1).optional().openapi({
      description: "The canvas's image, or a video's poster; absent for audio",
    }),
    placeholderCanvas: PlaceholderCanvas.optional(),
    items: z.array(AnnotationPage).length(1),
    annotations: z.array(CaptionPage).length(1).optional(),
  })
  .openapi('IiifCanvas');

export const DatasetRef = z
  .object({
    id: Id,
    type: z.literal('Dataset'),
    format: z.literal('application/json'),
    label: LanguageMap,
  })
  .openapi('IiifDataset', { description: 'The same record in the Public API' });

export const CollectionRef = z
  .object({ id: Id, type: z.literal('Collection'), label: LanguageMap })
  .openapi('IiifCollectionRef');

export const Rendering = z
  .object({
    id: Id.openapi({ description: 'The PDF, served from `/media/...` (ADR 0032)' }),
    type: z.literal('Text'),
    label: LanguageMap,
    format: z.literal('application/pdf'),
  })
  .openapi('IiifRendering', { description: 'An alternative representation: the original PDF' });

export const ManifestRef = z
  .object({
    id: Id,
    type: z.literal('Manifest'),
    label: LanguageMap,
    thumbnail: z.array(ImageResource).length(1).optional(),
  })
  .openapi('IiifManifestRef');

export const Manifest = z
  .object({
    '@context': z.literal(PRESENTATION_CONTEXT),
    id: Id,
    type: z.literal('Manifest'),
    label: LanguageMap,
    summary: LanguageMap.optional(),
    metadata: z.array(MetadataEntry),
    requiredStatement: MetadataEntry.optional(),
    rights: z.string().optional().openapi({
      description: 'rightsstatements.org or creativecommons.org URI (http, as published)',
    }),
    navDate: z.iso.datetime().optional(),
    behavior: z.array(z.enum(WORK_BEHAVIORS)).length(1).optional(),
    thumbnail: z.array(ImageResource).length(1).optional().openapi({
      description: "The work's image; absent when it has none (audio alone)",
    }),
    seeAlso: z.array(DatasetRef).length(1),
    partOf: z.array(CollectionRef).optional(),
    rendering: z.array(Rendering).min(1).optional().openapi({
      description: "The work's PDFs for download, in rank order (document works)",
    }),
    items: z.array(Canvas).min(1).openapi({
      description:
        'One canvas per access image, PDF page, video or audio file, in rank then page order',
    }),
  })
  .openapi('IiifManifest', {
    description: 'IIIF Presentation 3 Manifest of a public work',
    externalDocs: { url: 'https://iiif.io/api/presentation/3.0/#52-manifest' },
  });

export const Collection = z
  .object({
    '@context': z.literal(PRESENTATION_CONTEXT),
    id: Id,
    type: z.literal('Collection'),
    label: LanguageMap,
    summary: LanguageMap.optional(),
    thumbnail: z.array(ImageResource).length(1).optional(),
    seeAlso: z.array(DatasetRef).length(1),
    items: z.array(ManifestRef).openapi({
      description: 'Public member works with something to show, in collection order',
    }),
  })
  .openapi('IiifCollection', {
    description: 'IIIF Presentation 3 Collection of a public collection',
    externalDocs: { url: 'https://iiif.io/api/presentation/3.0/#51-collection' },
  });

export type LanguageMap = z.infer<typeof LanguageMap>;
export type MetadataEntry = z.infer<typeof MetadataEntry>;
export type ImageResource = z.infer<typeof ImageResource>;
export type AnnotationPage = z.infer<typeof AnnotationPage>;
export type CaptionPage = z.infer<typeof CaptionPage>;
export type PlaceholderCanvas = z.infer<typeof PlaceholderCanvas>;
export type Canvas = z.infer<typeof Canvas>;
export type Manifest = z.infer<typeof Manifest>;
export type Collection = z.infer<typeof Collection>;
export type Rendering = z.infer<typeof Rendering>;
