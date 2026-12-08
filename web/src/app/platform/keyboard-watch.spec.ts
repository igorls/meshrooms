import { watchKeyboard } from './keyboard-watch';

describe('watchKeyboard', () => {
  const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  let listeners: Set<() => void>;
  let viewport: { width: number; height: number; addEventListener: unknown; removeEventListener: unknown };

  beforeEach(() => {
    listeners = new Set();
    viewport = {
      width: 390,
      height: 844,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  });

  afterEach(() => {
    if (original) Object.defineProperty(window, 'visualViewport', original);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  });

  function resize(width: number, height: number): void {
    viewport.width = width;
    viewport.height = height;
    for (const listener of listeners) listener();
  }

  it('marks the host while the viewport has lost a keyboard’s height at the same width', () => {
    const host = document.createElement('div');
    const stop = watchKeyboard(host);
    expect(host.hasAttribute('data-keyboard')).toBe(false);

    resize(390, 480);
    expect(host.hasAttribute('data-keyboard')).toBe(true);

    // A browser bar sliding in or out is not a keyboard.
    resize(390, 788);
    expect(host.hasAttribute('data-keyboard')).toBe(false);
    stop();
  });

  it('starts over when the phone is turned, and clears its mark when it stops', () => {
    const host = document.createElement('div');
    const stop = watchKeyboard(host);
    resize(844, 390);
    expect(host.hasAttribute('data-keyboard')).toBe(false);
    resize(844, 180);
    expect(host.hasAttribute('data-keyboard')).toBe(true);

    stop();
    expect(host.hasAttribute('data-keyboard')).toBe(false);
    expect(listeners.size).toBe(0);
  });
});
