/**
 * Shared setup for the web unit tests (`ng test`: Vitest on jsdom), loaded before every spec file.
 *
 * The Angular runner does not isolate spec files: one worker runs many files in the same jsdom window, so whatever a
 * file changes on that window stays there for the files after it, and a spec could pass or fail depending on which
 * files the worker ran first. This setup gives every test the same window, whatever ran before it.
 */
import { afterEach, beforeEach, vi } from 'vitest';

const win = document.defaultView ?? window;

/** jsdom has no `matchMedia`. Every test starts with this one: no query matches, and none ever changes. */
function matchMediaStub(query: string): MediaQueryList {
  return {
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  };
}

function installMatchMedia(): void {
  for (const target of new Set<object>([win, globalThis])) {
    Object.defineProperty(target, 'matchMedia', { configurable: true, writable: true, value: matchMediaStub });
  }
}

/**
 * jsdom runs animation frames from one interval that it starts with the global `setInterval` when a frame is first
 * asked for, and stops when no frame is waiting. A test that fakes `setInterval` while a frame is asked for leaves
 * jsdom holding a fake interval: once real timers are back, it never fires, and no frame runs again in that worker.
 * A frame that always asks for the next one keeps jsdom's interval real and running from the first spec on, so a
 * fake clock in one test cannot stop frames for the tests after it.
 */
const FRAME_LOOP = Symbol.for('meshrooms.test-setup.frame-loop');

function keepFramesRunning(): void {
  const host = win as unknown as Record<symbol, boolean | undefined>;
  if (host[FRAME_LOOP]) return;
  host[FRAME_LOOP] = true;
  // jsdom's own function, kept so a spec that spies on requestAnimationFrame does not catch the loop.
  const requestFrame = win.requestAnimationFrame.bind(win);
  const next = (): void => {
    requestFrame(next);
  };
  requestFrame(next);
}

installMatchMedia();
keepFramesRunning();

beforeEach(() => {
  // A spec may answer queries its own way (vi.spyOn, or another stub); the next test starts from the default again.
  installMatchMedia();
});

afterEach(() => {
  // A test that fails before restoring real timers must not hand its fake clock to the tests after it.
  vi.useRealTimers();
});
