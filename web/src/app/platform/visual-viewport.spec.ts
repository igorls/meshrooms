import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VisualViewport } from './visual-viewport';

interface FakeVisualViewport {
  height: number;
  offsetTop: number;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  emit: (type: string) => void;
}

function makeFakeVisualViewport(height: number, offsetTop: number): FakeVisualViewport {
  const listeners = new Map<string, Set<() => void>>();
  return {
    height,
    offsetTop,
    addEventListener(type: string, listener: () => void) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
}

describe('VisualViewport', () => {
  const originalVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalVv) Object.defineProperty(window, 'visualViewport', originalVv);
    else delete (window as { visualViewport?: unknown }).visualViewport;
    if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
  });

  it('floors fractional viewport height and clamps stale offsetTop so shell never exceeds innerHeight', () => {
    const fakeVv = makeFakeVisualViewport(899.6, 0);
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: fakeVv });
    const pending: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      pending.push(cb);
      return pending.length;
    });
    const flushRaf = () => {
      const batch = pending.splice(0, pending.length);
      for (const cb of batch) cb(0);
    };

    const service = TestBed.inject(VisualViewport);
    const host = document.createElement('div');
    const detach = service.attach(host);

    try {
      // Fractional height floors down instead of rounding up past the viewport.
      expect(host.style.getPropertyValue('--vvh')).toBe('899px');
      expect(host.style.getPropertyValue('--vv-offset')).toBe('0px');

      // Mobile keyboard shrinks visualViewport and shifts offsetTop within innerHeight.
      fakeVv.height = 500;
      fakeVv.offsetTop = 120;
      fakeVv.emit('resize');
      flushRaf();
      expect(host.style.getPropertyValue('--vvh')).toBe('500px');
      expect(host.style.getPropertyValue('--vv-offset')).toBe('120px');

      // Stale offsetTop when visualViewport returns to full height is clamped back to 0px.
      fakeVv.height = 900;
      fakeVv.offsetTop = 260;
      fakeVv.emit('scroll');
      flushRaf();
      expect(host.style.getPropertyValue('--vvh')).toBe('900px');
      expect(host.style.getPropertyValue('--vv-offset')).toBe('0px');
    } finally {
      detach();
    }
  });
});
