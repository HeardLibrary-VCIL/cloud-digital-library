import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// Session tests run in the node environment (WebCrypto); everything else in jsdom.
const browser = typeof window !== 'undefined';

afterEach(() => {
  if (!browser) return;
  cleanup();
  window.sessionStorage.clear();
});

// Whole-app renders compete for CPU when test files run in parallel; `findBy*` waits up to 3 s.
configure({ asyncUtilTimeout: 3000 });

const noop = (): void => undefined;

// jsdom has no layout engine or media queries; the components only need these to exist.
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
  if (!('scrollIntoView' in Element.prototype)) {
    Object.assign(Element.prototype, { scrollIntoView: noop });
  }
}
