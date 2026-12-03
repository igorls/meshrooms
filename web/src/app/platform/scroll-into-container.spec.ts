import { describe, expect, it } from 'vitest';
import { scrollIntoNearestContainer } from './scroll-into-container';

function mockRect(el: HTMLElement, top: number, bottom: number): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top,
      bottom,
      left: 0,
      right: 200,
      width: 200,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }),
  });
}

function mockScrollMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop = 0): void {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
  Object.defineProperty(el, 'clientTop', { configurable: true, value: 0 });
  el.scrollTop = scrollTop;
}

describe('scrollIntoNearestContainer', () => {
  it('scrolls only the nearest overflowing ancestor without touching outer scrollers or window', () => {
    const outer = document.createElement('div');
    outer.style.overflowY = 'auto';
    mockScrollMetrics(outer, 2000, 600, 0);
    mockRect(outer, 0, 600);

    const inner = document.createElement('div');
    inner.style.overflowY = 'auto';
    mockScrollMetrics(inner, 1400, 400, 50);
    mockRect(inner, 100, 500);

    const item = document.createElement('div');
    mockRect(item, 560, 620);

    inner.appendChild(item);
    outer.appendChild(inner);
    document.body.appendChild(outer);

    try {
      scrollIntoNearestContainer(item);
      // Item bottom (620) is 120px below inner's visible bottom (500): scroll down 120px.
      expect(inner.scrollTop).toBe(170);
      // Outer scrollable container and window are untouched.
      expect(outer.scrollTop).toBe(0);
      expect(window.scrollY).toBe(0);

      // Item above visible top (60 vs 100): scroll up 40px.
      mockRect(item, 60, 110);
      scrollIntoNearestContainer(item);
      expect(inner.scrollTop).toBe(130);
      expect(outer.scrollTop).toBe(0);

      // Item already fully inside [100, 500]: no scroll change.
      mockRect(item, 150, 210);
      scrollIntoNearestContainer(item);
      expect(inner.scrollTop).toBe(130);
    } finally {
      outer.remove();
    }
  });

  it('never scrolls document.body or document.documentElement when no inner scroller overflows', () => {
    const wrapper = document.createElement('div');
    wrapper.style.overflowY = 'visible';
    const item = document.createElement('div');
    mockRect(item, 1200, 1260);

    wrapper.appendChild(item);
    document.body.appendChild(wrapper);

    const prevBodyTop = document.body.scrollTop;
    const prevDocTop = document.documentElement.scrollTop;

    try {
      scrollIntoNearestContainer(item);
      expect(document.body.scrollTop).toBe(prevBodyTop);
      expect(document.documentElement.scrollTop).toBe(prevDocTop);
      expect(window.scrollY).toBe(0);
    } finally {
      wrapper.remove();
    }
  });
});
