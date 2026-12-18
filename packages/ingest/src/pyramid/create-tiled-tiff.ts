// Copyright 2019 Northwestern University
// SPDX-License-Identifier: Apache-2.0
//
// Lifted from samvera/serverless-iiif src/utils/create-tiled-tiff.ts at
// 98f20a27a5830e1eb34ef4280cc1f88718513340 (see LICENSE and README.md in this directory): the
// sharp pipeline and its parameters (largest edge 15,000 px, no alpha, EXIF orientation applied,
// JPEG-compressed quality-75 tiled pyramid with 256 px tiles) and the iiif-* metadata it derives.
// Modified by Cloud Digital Library contributors, 2026:
// - reads and writes local files (the ingest pyramid step streams them through /tmp, ADR 0026)
//   instead of buffering the whole pyramid in memory with concat-stream; S3 transfers, the CLI
//   entry point and the credential handling are left out;
// - the geometry comes from the written file and is returned instead of uploaded;
// - an input-size guard, sharp's cache disabled and errors mapped for the ingest workflow;
// - also takes raw pixels (a rendered PDF page, S16d; a decoded JPEG 2000 image, S16h) instead
//   of a file, and reads any page of a multi-page TIFF (S16h);
// - ported to the repository's strict TypeScript settings.

import { PYRAMID_TILE_SIZE, type PyramidGeometry } from '@cdl/iiif-image/pyramid-metadata';
import sharp, { type Metadata } from 'sharp';

/** Pyramids are at most this many pixels on their longer edge (upstream `MAX_DIMENSION`). */
export const MAX_DIMENSION = 15000;

/** Upstream's tile edge; the IIIF Lambda's default too. */
export const TILE_SIZE = PYRAMID_TILE_SIZE;

// Each invocation handles one image; libvips' operation cache would only hold memory.
sharp.cache(false);

export interface PyramidLimits {
  /** Inputs with more pixels than this are refused before decoding (ADR 0026). */
  readonly maxInputPixels: number;
}

export class UnreadableImageError extends Error {
  override readonly name = 'UnreadableImageError';
}

export class ImageTooLargeError extends Error {
  override readonly name = 'ImageTooLargeError';
}

/**
 * Raw 8-bit pixels, interleaved, rows without padding: a rendered PDF page (RGBA) or a decoded
 * JPEG 2000 image (gray or RGB).
 */
export interface RawPixels {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** Samples per pixel: 4 (RGBA) unless given. */
  readonly channels?: 1 | 3 | 4;
  /** Every pixel is gray: the pyramid is written in one channel. */
  readonly grayscale: boolean;
}

export interface PyramidOptions {
  /** The directory of a multi-page TIFF to read (0, the first, by default). */
  readonly page?: number;
}

export interface PyramidOutcome {
  /** The pyramid's geometry (`pages` is the number of levels). */
  readonly geometry: PyramidGeometry;
  /** The input's size in pixels. */
  readonly input: { readonly width: number; readonly height: number };
}

/**
 * Writes the pyramid TIFF of the image at `source` (a file, or raw pixels) to `destination` and
 * returns its geometry, streaming: sharp reads the input sequentially and
 * libvips writes the levels as the input passes, so memory stays bounded by the image width,
 * not its area.
 */
export async function createPyramidTiff(
  source: string | RawPixels,
  destination: string,
  limits: PyramidLimits,
  options: PyramidOptions = {},
): Promise<PyramidOutcome> {
  if (typeof source !== 'string') return createPyramidFromPixels(source, destination, limits);
  const page = options.page !== undefined ? { page: options.page } : {};
  let input: Metadata;
  try {
    input = await sharp(source, { limitInputPixels: false, ...page }).metadata();
  } catch (error) {
    throw new UnreadableImageError(`The image cannot be read: ${messageOf(error)}`);
  }
  const { width, height } = input;
  if (!(width > 0 && height > 0)) {
    throw new UnreadableImageError('The image has no dimensions');
  }
  if (width * height > limits.maxInputPixels) {
    throw new ImageTooLargeError(
      `The image is ${width} x ${height} px (${Math.round((width * height) / 1e6)} MP); the ` +
        `pyramid step accepts at most ${Math.round(limits.maxInputPixels / 1e6)} MP`,
    );
  }

  try {
    await sharp(source, {
      limitInputPixels: false,
      sequentialRead: true,
      unlimited: true,
      ...page,
    })
      .removeAlpha()
      .resize({
        width: MAX_DIMENSION,
        height: MAX_DIMENSION,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .rotate()
      // JPEG-in-TIFF holds 8-bit samples; 16-bit masters are reduced for the access copy.
      .toColourspace(input.channels === 1 || input.space === 'b-w' ? 'b-w' : 'srgb')
      .tiff({
        compression: 'jpeg',
        quality: 75,
        tile: true,
        tileHeight: TILE_SIZE,
        tileWidth: TILE_SIZE,
        pyramid: true,
      })
      .toFile(destination);
  } catch (error) {
    throw new UnreadableImageError(`The image cannot be decoded: ${messageOf(error)}`);
  }

  return outcome(destination, { width, height });
}

async function createPyramidFromPixels(
  source: RawPixels,
  destination: string,
  limits: PyramidLimits,
): Promise<PyramidOutcome> {
  const { width, height } = source;
  if (width * height > limits.maxInputPixels) {
    throw new ImageTooLargeError(
      `The image is ${width} x ${height} px; the pyramid step accepts at most ` +
        `${Math.round(limits.maxInputPixels / 1e6)} MP`,
    );
  }
  await sharp(source.data, {
    raw: { width, height, channels: source.channels ?? 4 },
    limitInputPixels: false,
    unlimited: true,
  })
    .removeAlpha()
    .resize({
      width: MAX_DIMENSION,
      height: MAX_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .toColourspace(source.grayscale ? 'b-w' : 'srgb')
    .tiff({
      compression: 'jpeg',
      quality: 75,
      tile: true,
      tileHeight: TILE_SIZE,
      tileWidth: TILE_SIZE,
      pyramid: true,
    })
    .toFile(destination);
  return outcome(destination, { width, height });
}

async function outcome(
  destination: string,
  input: PyramidOutcome['input'],
): Promise<PyramidOutcome> {
  const output = await sharp(destination, { limitInputPixels: false }).metadata();
  return {
    geometry: {
      width: output.width,
      height: output.height,
      pages: output.pages ?? 1,
      tileSize: TILE_SIZE,
    },
    input,
  };
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().split('\n')[0] ?? '';
}
