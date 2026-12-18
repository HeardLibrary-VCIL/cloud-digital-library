import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { players, support } from './hls-mock.js';
import { viewers } from './openseadragon-mock.js';

// Node-environment tests (build, lint, generated types) have no window.
const browser = typeof window !== 'undefined';

// jsdom cannot draw OpenSeadragon's canvas; the work page's viewer gets a recording stand-in.
vi.mock('openseadragon', () => import('./openseadragon-mock.js'));
// jsdom has no Media Source Extensions for hls.js; the player gets a recording stand-in.
vi.mock('hls.js/light', () => import('./hls-mock.js'));

afterEach(() => {
  if (!browser) return;
  cleanup();
  viewers.length = 0;
  players.length = 0;
  support.mse = true;
  window.localStorage.clear();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('style');
});

// Whole-site renders compete for CPU when test files run in parallel; `findBy*` waits up to 3 s.
configure({ asyncUtilTimeout: 3000 });

const noop = (): void => undefined;

// jsdom has no layout engine, media queries or scrolling; the components only need these to exist.
if (browser) {
  if (!('ResizeObserver' in globalThis)) {
    Object.assign(globalThis, {
      ResizeObserver: class {
        observe = noop;
        unobserve = noop;
        disconnect = noop;
      },
    });
  }
  if (typeof window.matchMedia !== 'function') {
    Object.assign(window, {
      matchMedia: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: noop,
        removeListener: noop,
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: () => false,
      }),
    });
  }
  Object.assign(window, { scrollTo: noop });
  // jsdom does not load media: no playback, and `canPlayType` knows no type (so hls.js plays).
  Object.assign(HTMLMediaElement.prototype, { load: noop, pause: noop });
  if (!('scrollIntoView' in Element.prototype)) {
    Object.assign(Element.prototype, { scrollIntoView: noop });
  }
}
