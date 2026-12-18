import { vi } from 'vitest';

/**
 * OpenSeadragon draws on a canvas, which jsdom lacks; tests get this stand-in instead
 * (`test/setup.ts` mocks the module). Each viewer is recorded in `viewers` with its options, the
 * images it opened and spies on the viewport, and `emit()` raises its events.
 */

type Handler = (event: Record<string, unknown>) => void;

export interface FakeViewer {
  readonly options: Record<string, unknown>;
  readonly opened: unknown[];
  readonly handlers: Map<string, Handler>;
  /** Raises `open`, `zoom` or `open-failed`. */
  readonly emit: (name: string, event?: Record<string, unknown>) => void;
  /** The viewport's zoom relative to the fitted view (above 1 is zoomed in). */
  zoom: number;
  readonly viewport: {
    readonly zoomBy: ReturnType<typeof vi.fn>;
    readonly goHome: ReturnType<typeof vi.fn>;
    readonly setRotation: ReturnType<typeof vi.fn>;
    readonly panBy: ReturnType<typeof vi.fn>;
    readonly applyConstraints: ReturnType<typeof vi.fn>;
    readonly getRotation: () => number;
    readonly getZoom: () => number;
    readonly getHomeZoom: () => number;
    readonly getBounds: () => { width: number; height: number };
  };
  readonly destroy: ReturnType<typeof vi.fn>;
}

export const viewers: FakeViewer[] = [];

class Point {
  constructor(
    readonly x: number,
    readonly y: number,
  ) {}
}

function OpenSeadragon(options: Record<string, unknown>) {
  const handlers = new Map<string, Handler>();
  let rotation = 0;
  const viewer: FakeViewer = {
    options,
    opened: [],
    handlers,
    zoom: 1,
    emit: (name, event = {}) => {
      handlers.get(name)?.(event);
    },
    viewport: {
      zoomBy: vi.fn(),
      goHome: vi.fn(),
      setRotation: vi.fn((degrees: number) => {
        rotation = degrees;
      }),
      panBy: vi.fn(),
      applyConstraints: vi.fn(),
      getRotation: () => rotation,
      getZoom: () => viewer.zoom,
      getHomeZoom: () => 1,
      getBounds: () => ({ width: 1, height: 1 }),
    },
    destroy: vi.fn(),
  };
  viewers.push(viewer);
  return {
    ...viewer,
    addHandler: (name: string, handler: Handler) => {
      handlers.set(name, handler);
    },
    open: (sources: unknown) => {
      viewer.opened.push(sources);
    },
    // Image zoom = viewport zoom × 0.25 (a 4,000 px image fitted into 1,000 px).
    world: { getItemAt: () => ({ viewportToImageZoom: (zoom: number) => zoom * 0.25 }) },
  };
}
OpenSeadragon.Point = Point;

export default OpenSeadragon;
