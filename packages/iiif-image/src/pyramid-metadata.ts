/**
 * The S3 object metadata a pyramid TIFF carries so the IIIF Lambda can answer `info.json`
 * without reading the image (one HeadObject instead of a TIFF parse). The keys are the ones the
 * serverless-iiif resolver reads (`iiif-width`, `iiif-height`, `iiif-pages`, `iiif-tilesize`);
 * the pyramid step of ingest (S5b) writes them and the integration fixtures use the same helper.
 */

export interface PyramidGeometry {
  readonly width: number;
  readonly height: number;
  /** Number of pyramid levels (TIFF pages). */
  readonly pages: number;
  readonly tileSize: number;
}

/** Edge length of pyramid tiles, matching serverless-iiif's tiled-TIFF defaults. */
export const PYRAMID_TILE_SIZE = 256;

export function pyramidMetadata(geometry: PyramidGeometry): Record<string, string> {
  for (const [name, value] of Object.entries(geometry)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`Pyramid ${name} must be a positive integer, got ${String(value)}`);
    }
  }
  return {
    'iiif-width': String(geometry.width),
    'iiif-height': String(geometry.height),
    'iiif-pages': String(geometry.pages),
    'iiif-tilesize': String(geometry.tileSize),
  };
}
