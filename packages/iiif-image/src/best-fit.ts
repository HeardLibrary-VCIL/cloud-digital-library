import { Processor, Versions, type ImageGeometry } from 'iiif-processor';

const BEST_FIT = /^!(\d+),(\d+)$/;

/**
 * Rewrites a IIIF Image API 3.0 best-fit size (`!w,h`) that iiif-processor 8 would wrongly
 * refuse into an equivalent size it accepts.
 *
 * IIIF 3 says `!w,h` returns the largest image that fits within w × h *and* within the region
 * (no upscaling unless `^` is given). iiif-processor 8.0.4 (and 8.1.0-rc.0) instead compares
 * the box itself with the region and answers 400 "Requested size requires upscaling" whenever
 * either side of the region is smaller than the box, even when the fitted size is a downscale:
 * a 553 × 1467 image at `!600,600` should be 226 × 600.
 *
 * Only sizes the library would refuse are rewritten, so every size it already handles renders
 * exactly as before. When the box exceeds the region on both axes the result is `max` (the
 * region at its own size); otherwise it is `w,` or `,h`, whichever side constrains the fit,
 * which is the size the library computes for `!w,h` and is never larger than the region.
 * `^!w,h` (upscaling allowed) and every other size form are returned unchanged.
 */
export function bestFitSize(
  size: string,
  region: string,
  dims: { width: number; height: number },
): string {
  const match = BEST_FIT.exec(size);
  if (!match) return size;
  const boxWidth = Number(match[1]);
  const boxHeight = Number(match[2]);
  let regionWidth: number;
  let regionHeight: number;
  try {
    ({ width: regionWidth, height: regionHeight } = new Versions[3].Calculator(dims)
      .region(region)
      .info().region);
  } catch {
    // An invalid region: leave the request alone so the library reports it.
    return size;
  }
  if (boxWidth <= regionWidth && boxHeight <= regionHeight) return size;
  const widthScale = boxWidth / regionWidth;
  const heightScale = boxHeight / regionHeight;
  if (widthScale >= 1 && heightScale >= 1) return 'max';
  return widthScale <= heightScale ? `${boxWidth},` : `,${boxHeight}`;
}

/** iiif-processor's Processor with `bestFitSize` applied to v3 image requests. */
export class BestFitProcessor extends Processor {
  override operations(geometry: ImageGeometry): ReturnType<Processor['operations']> {
    const largest = geometry.sizes?.[0];
    if (this.version === 3 && largest && this.size && this.region) {
      this.size = bestFitSize(this.size, this.region, largest);
    }
    return super.operations(geometry);
  }
}
