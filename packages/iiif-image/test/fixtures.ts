import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { PYRAMID_TILE_SIZE, pyramidMetadata } from '../src/pyramid-metadata.js';

/**
 * The IIIF Image API validator's test image (1000×1000 PNG, Apache-2.0, see
 * THIRD_PARTY_LICENSES.md). Its file name is its identifier, which happens to be a UUID, so
 * the same image serves the unit tests, the integration tests and `iiif-validate.py`.
 */
export const VALIDATOR_IMAGE_ID = '67352ccc-d1b0-11e1-89ae-279075081939';

export function validatorImage(): Buffer {
  return readFileSync(join(import.meta.dirname, 'fixtures', `${VALIDATOR_IMAGE_ID}.png`));
}

export interface PyramidFixture {
  readonly body: Buffer;
  /** S3 object metadata, as ingest will write it. */
  readonly metadata: Record<string, string>;
  readonly width: number;
  readonly height: number;
}

/**
 * Converts an image into a tiled, JPEG-compressed pyramid TIFF with the same tile size and
 * metadata keys the ingest pyramid step uses (S5b).
 */
export async function buildPyramid(input: Buffer, quality = 90): Promise<PyramidFixture> {
  const body = await sharp(input)
    .removeAlpha()
    .tiff({
      compression: 'jpeg',
      quality,
      tile: true,
      tileWidth: PYRAMID_TILE_SIZE,
      tileHeight: PYRAMID_TILE_SIZE,
      pyramid: true,
    })
    .toBuffer();
  const { width, height, pages } = await sharp(body).metadata();
  return {
    body,
    metadata: pyramidMetadata({ width, height, pages: pages ?? 1, tileSize: PYRAMID_TILE_SIZE }),
    width,
    height,
  };
}
