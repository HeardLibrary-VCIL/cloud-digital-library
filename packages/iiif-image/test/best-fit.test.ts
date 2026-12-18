import { describe, expect, it } from 'vitest';
import { bestFitSize } from '../src/best-fit.js';

const TALL = { width: 553, height: 1467 };

describe('bestFitSize', () => {
  it.each([
    // Sizes iiif-processor already renders are unchanged.
    ['!300,300', 'full', '!300,300'],
    ['!553,1467', 'full', '!553,1467'],
    // The box exceeds one side of the region: fit by the constraining side.
    ['!600,600', 'full', ',600'],
    ['!600,1000', 'full', ',1000'],
    ['!500,1600', 'full', '500,'],
    // The box exceeds both sides: the region at its own size.
    ['!600,1600', 'full', 'max'],
    ['!1600,1600', 'full', 'max'],
    ['!600,600', '0,0,553,400', 'max'],
    ['!600,300', 'square', ',300'],
    // Not best-fit, or upscaling explicitly allowed: unchanged.
    ['^!1600,1600', 'full', '^!1600,1600'],
    ['600,', 'full', '600,'],
    ['600,1600', 'full', '600,1600'],
    ['max', 'full', 'max'],
    ['pct:50', 'full', 'pct:50'],
    // An invalid region is left for the library to report.
    ['!600,600', 'nonsense', '!600,600'],
    ['!600,600', '600,0,10,10', '!600,600'],
  ])('%s of region %s → %s', (size, region, expected) => {
    expect(bestFitSize(size, region, TALL)).toBe(expected);
  });
});
