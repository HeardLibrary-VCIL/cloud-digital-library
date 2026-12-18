import { createRequire } from 'node:module';
import sharp from 'sharp';

/**
 * Images for the S16h tests (ADR 0037), generated so their content is in the code rather than
 * in binary fixtures: JPEG 2000 files encoded with the full build of
 * `@cornerstonejs/codec-openjpeg` (its encoder writes raw codestreams, which these helpers wrap
 * in JP2 or JPX boxes), and multi-page TIFFs written by sharp.
 */

interface J2KEncoder {
  getDecodedBuffer(frame: {
    width: number;
    height: number;
    bitsPerSample: number;
    componentCount: number;
    isSigned: boolean;
  }): Uint8Array;
  getEncodedBuffer(): Uint8Array;
  setDecompositions(levels: number): void;
  setQuality(lossless: boolean, quality: number): void;
  encode(): void;
  delete(): void;
}

const require = createRequire(import.meta.url);
const encoderFactory = require('@cornerstonejs/codec-openjpeg/wasmjs') as (options: {
  print: () => void;
  printErr: () => void;
}) => Promise<{ J2KEncoder: new () => J2KEncoder }>;

export interface Jpeg2000Options {
  readonly width: number;
  readonly height: number;
  /** 1 (gray), 3 (RGB) or 4 (RGBA). */
  readonly channels?: 1 | 3 | 4;
  readonly bits?: 8 | 16;
  /** `jp2` and `jpx` files, or a raw codestream (`j2c`). */
  readonly format?: 'jp2' | 'jpx' | 'j2c';
  /** Resolution levels below full resolution (OpenJPEG's default is 5). */
  readonly levels?: number;
  /** The `colr` box's enumerated colour space (16 sRGB, 17 gray, 18 sYCC). */
  readonly colourSpace?: number;
  /** Sample `channel` of pixel (`x`, `y`) at full scale (0..1); a red-to-blue split by default. */
  readonly sample?: (x: number, y: number, channel: number) => number;
}

/** Red on the left half, blue on the right (gray: dark, then light). */
const SPLIT = (width: number) => (x: number, _y: number, channel: number) => {
  const left = x < width / 2;
  if (channel === 3) return 1;
  return [left ? 0.8 : 0.1, 0.1, left ? 0.1 : 0.8][channel] ?? 0;
};

function box(type: string, ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

/** A JPEG 2000 image: a JP2 or JPX file (signature, file type, header boxes) or a codestream. */
export async function jpeg2000(options: Jpeg2000Options): Promise<Uint8Array> {
  const { width, height } = options;
  const channels = options.channels ?? 3;
  const bits = options.bits ?? 8;
  const sample = options.sample ?? SPLIT(width);
  const openjpeg = await encoderFactory({ print: () => undefined, printErr: () => undefined });
  const encoder = new openjpeg.J2KEncoder();
  let codestream: Buffer;
  try {
    const pixels = encoder.getDecodedBuffer({
      width,
      height,
      bitsPerSample: bits,
      componentCount: channels,
      isSigned: false,
    });
    const max = 2 ** bits - 1;
    const view = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        for (let c = 0; c < channels; c += 1) {
          const value = Math.round(
            Math.min(Math.max(sample(x, y, channels === 1 ? 0 : c), 0), 1) * max,
          );
          const at = (y * width + x) * channels + c;
          if (bits === 16) view.setUint16(at * 2, value, true);
          else view.setUint8(at, value);
        }
      }
    }
    encoder.setDecompositions(options.levels ?? 5);
    encoder.setQuality(true, 0);
    encoder.encode();
    codestream = Buffer.from(encoder.getEncodedBuffer());
  } finally {
    encoder.delete();
  }
  const format = options.format ?? 'jp2';
  if (format === 'j2c') return codestream;
  const brand = Buffer.from(format === 'jpx' ? 'jpx ' : 'jp2 ', 'latin1');
  const ihdr = Buffer.alloc(14);
  ihdr.writeUInt32BE(height, 0);
  ihdr.writeUInt32BE(width, 4);
  ihdr.writeUInt16BE(channels, 8);
  ihdr[10] = bits - 1;
  ihdr[11] = 7;
  const colr = Buffer.alloc(7);
  colr[0] = 1;
  colr.writeUInt32BE(options.colourSpace ?? (channels === 1 ? 17 : 16), 3);
  return Buffer.concat([
    box('jP  ', Buffer.from([0x0d, 0x0a, 0x87, 0x0a])),
    box('ftyp', brand, Buffer.alloc(4), brand, Buffer.from('jp2 ', 'latin1')),
    box('jp2h', box('ihdr', ihdr), box('colr', colr)),
    box('jp2c', codestream),
  ]);
}

/**
 * A multi-page TIFF of `width` x `height` pages, one directory per page in `backgrounds`' colours
 * (as scanners write books), LZW-compressed.
 */
export async function multiPageTiff(
  width: number,
  height: number,
  backgrounds: readonly { r: number; g: number; b: number }[],
): Promise<Uint8Array> {
  const images = await Promise.all(
    backgrounds.map((background) =>
      sharp({ create: { width, height, channels: 3, background } })
        .png()
        .toBuffer(),
    ),
  );
  return sharp(images, { join: { animated: true } })
    .tiff({ compression: 'lzw' })
    .toBuffer();
}

/** A pyramid TIFF (full resolution, then reduced-resolution directories), which is one image. */
export async function pyramidTiff(width: number, height: number): Promise<Uint8Array> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 30, g: 120, b: 60 } },
  })
    .tiff({ compression: 'jpeg', tile: true, pyramid: true })
    .toBuffer();
}
