import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// jsdom has neither ResizeObserver nor matchMedia; recharts (responsive sizing) and the theme
// query need harmless stand-ins. Charts render at zero size in tests, which is fine: component
// tests assert on text and test ids, not on pixels.
class ResizeObserverStub {
  observe(): void {
    // no layout in jsdom
  }
  unobserve(): void {
    // no layout in jsdom
  }
  disconnect(): void {
    // no layout in jsdom
  }
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
}
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

// vitest does not expose `afterEach` globally, so testing-library cannot register its own cleanup.
afterEach(() => {
  cleanup();
});

// No test may reach the network (AGENTS.md invariant 6, SECURITY §2): any fetch or WebSocket that a test
// did not stub explicitly (see `stubFetch` / `WebSocketImpl`) fails loudly instead of leaving the sandbox.
const networkDisabled = (what: string) => (): never => {
  throw new Error(`${what} is disabled in tests; stub it explicitly`);
};
vi.stubGlobal('fetch', networkDisabled('fetch'));
vi.stubGlobal('WebSocket', networkDisabled('WebSocket'));
