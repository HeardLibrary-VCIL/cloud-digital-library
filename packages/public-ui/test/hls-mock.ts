import { vi } from 'vitest';

/**
 * hls.js needs Media Source Extensions, which jsdom lacks; tests get this stand-in instead
 * (`test/setup.ts` mocks `hls.js/light`). Each player is recorded in `players` with the stream it
 * loaded and the element it attached to, and `emit()` raises its events.
 */

type Handler = (event: string, data: Record<string, unknown>) => void;

export interface FakeHls {
  /** What it was created with (`startPosition`). */
  readonly config: Record<string, unknown>;
  source: string | undefined;
  media: HTMLMediaElement | undefined;
  readonly handlers: Map<string, Handler>;
  readonly destroy: ReturnType<typeof vi.fn>;
  /** Raises `hlsError` and the like. */
  readonly emit: (event: string, data: Record<string, unknown>) => void;
}

export const players: FakeHls[] = [];

/** Whether the browser has Media Source Extensions (`Hls.isSupported()`). */
export const support = { mse: true };

class Hls implements FakeHls {
  static readonly Events = { ERROR: 'hlsError' };
  static isSupported(): boolean {
    return support.mse;
  }

  source: string | undefined;
  media: HTMLMediaElement | undefined;
  readonly handlers = new Map<string, Handler>();
  readonly destroy = vi.fn();

  constructor(readonly config: Record<string, unknown> = {}) {
    players.push(this);
  }

  on(event: string, handler: Handler): void {
    this.handlers.set(event, handler);
  }

  loadSource(source: string): void {
    this.source = source;
  }

  attachMedia(media: HTMLMediaElement): void {
    this.media = media;
  }

  emit(event: string, data: Record<string, unknown>): void {
    this.handlers.get(event)?.(event, data);
  }
}

export default Hls;
