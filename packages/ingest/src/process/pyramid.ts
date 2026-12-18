import type { Logger } from '@aws-lambda-powertools/logger';
import { pyramidKey } from '@cdl/iiif-image/pairtree';
import { pyramidMetadata } from '@cdl/iiif-image/pyramid-metadata';
import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createPyramidTiff,
  ImageTooLargeError,
  MAX_DIMENSION,
  UnreadableImageError,
  type PyramidLimits,
  type RawPixels,
} from '../pyramid/create-tiled-tiff.js';
import { PermanentError } from './errors.js';
import {
  decodeJpeg2000,
  isJpeg2000,
  Jpeg2000Error,
  Jpeg2000TooLargeError,
} from './jpeg2000/openjpeg.js';
import type { PyramidResult } from './events.js';
import type { ObjectRef, ObjectStore } from './objects.js';

/**
 * The pyramid step (build plan §4, §6.4; ADR 0026): the master is downloaded to /tmp, turned into
 * a tiled pyramid TIFF there and uploaded to the derivatives bucket under the file set's pairtree
 * key with the `iiif-*` metadata the IIIF Lambda answers `info.json` from (ADR 0015). Neither
 * the master nor the pyramid is ever held in memory as a whole, except a JPEG 2000 master, which
 * OpenJPEG decodes to pixels first (S16h, ADR 0037).
 */

/**
 * The largest input, in pixels, the pyramid step accepts at the sandbox's 3008 MB Lambda memory
 * (ADR 0026). Larger images fail their row with `image-too-large` instead of running out of
 * memory.
 */
export const PYRAMID_MAX_INPUT_PIXELS = 400_000_000;

/** Prefix of this step's scratch directories in /tmp. */
const SCRATCH = 'cdl-pyramid-';

export interface PyramidDeps {
  readonly store: ObjectStore;
  readonly derivativesBucket: string;
  readonly limits: PyramidLimits;
  /** Where scratch directories go: /tmp in Lambda. */
  readonly tmpDir: string;
  readonly logger?: Logger;
}

/** Bytes that tell a JPEG 2000 master from the formats sharp reads itself. */
const SIGNATURE_BYTES = 12;

/** The first bytes of the local file at `path`. */
async function headOf(path: string): Promise<Uint8Array> {
  const file = await open(path, 'r');
  try {
    const head = new Uint8Array(SIGNATURE_BYTES);
    const { bytesRead } = await file.read(head, 0, SIGNATURE_BYTES, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/**
 * A JPEG 2000 master as pixels, at the resolution that suits the pyramid's largest edge and the
 * decoder's heap (`chooseReduction`).
 */
async function decodedJpeg2000(path: string, logger: Logger | undefined): Promise<RawPixels> {
  const started = Date.now();
  let decoded;
  try {
    decoded = await decodeJpeg2000(path, { maxEdge: MAX_DIMENSION });
  } catch (error) {
    if (error instanceof Jpeg2000TooLargeError) {
      throw new PermanentError('image-too-large', error.message);
    }
    if (error instanceof Jpeg2000Error) throw new PermanentError('image-unreadable', error.message);
    throw error;
  }
  const { header, reduction } = decoded;
  logger?.info('JPEG 2000 decoded', {
    width: header.width,
    height: header.height,
    components: header.components,
    bitDepth: header.bitDepth,
    levels: header.levels,
    colourSpace: header.colourSpace,
    reduction,
    decodedWidth: decoded.width,
    decodedHeight: decoded.height,
    decodeMs: Date.now() - started,
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  });
  return {
    data: decoded.data,
    width: decoded.width,
    height: decoded.height,
    channels: decoded.channels,
    grayscale: decoded.channels === 1,
  };
}

/** Removes scratch directories an earlier, crashed invocation left in this environment. */
async function sweep(tmpDir: string): Promise<void> {
  const entries = await readdir(tmpDir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((name) => name.startsWith(SCRATCH))
      .map((name) => rm(join(tmpDir, name), { recursive: true, force: true })),
  );
}

export async function pyramidStep(
  deps: PyramidDeps,
  fileSetId: string,
  master: ObjectRef,
): Promise<PyramidResult> {
  await sweep(deps.tmpDir);
  const dir = await mkdtemp(join(deps.tmpDir, SCRATCH));
  try {
    const source = join(dir, 'master');
    const destination = join(dir, 'pyramid.tif');
    const started = Date.now();
    await deps.store.download(master, source);
    const downloaded = Date.now();
    const input = isJpeg2000(await headOf(source))
      ? await decodedJpeg2000(source, deps.logger)
      : source;
    let built;
    try {
      built = await createPyramidTiff(input, destination, deps.limits);
    } catch (error) {
      if (error instanceof ImageTooLargeError) {
        throw new PermanentError('image-too-large', error.message);
      }
      if (error instanceof UnreadableImageError) {
        throw new PermanentError('image-unreadable', error.message);
      }
      throw error;
    }
    const { geometry } = built;
    const pyramided = Date.now();
    const key = pyramidKey(fileSetId);
    await deps.store.upload(
      destination,
      { bucket: deps.derivativesBucket, key },
      { contentType: 'image/tiff', metadata: pyramidMetadata(geometry) },
    );
    // What ADR 0026's limit rests on: time per phase and the process's peak memory.
    deps.logger?.info('Pyramid built', {
      inputWidth: built.input.width,
      inputHeight: built.input.height,
      inputMegapixels: Math.round((built.input.width * built.input.height) / 1e6),
      masterBytes: (await stat(source)).size,
      pyramidBytes: (await stat(destination)).size,
      levels: geometry.pages,
      downloadMs: downloaded - started,
      pyramidMs: pyramided - downloaded,
      uploadMs: Date.now() - pyramided,
      maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    });
    return { key, width: geometry.width, height: geometry.height, pages: geometry.pages };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
