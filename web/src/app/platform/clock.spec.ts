import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { Clock } from './clock';
import { Visibility } from './visibility';

describe('Clock', () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('ticks halfMinute every 30s and second only while acquired and visible', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T12:00:00.000Z'));

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    TestBed.configureTestingModule({ providers: [Clock, Visibility] });
    const clock = TestBed.inject(Clock);
    TestBed.tick();

    const t0 = clock.halfMinute();
    const s0 = clock.second();

    vi.advanceTimersByTime(5_000);
    // Not acquired yet: second() should not tick
    expect(clock.second()).toBe(s0);

    const release = clock.acquireSecond();
    vi.advanceTimersByTime(3_000);
    expect(clock.second()).toBeGreaterThan(s0);

    release();
    const sAfterRelease = clock.second();
    vi.advanceTimersByTime(3_000);
    expect(clock.second()).toBe(sAfterRelease);

    vi.advanceTimersByTime(25_000);
    expect(clock.halfMinute()).toBeGreaterThan(t0);

    // Hidden stops timers
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    TestBed.tick();

    const halfBeforeHide = clock.halfMinute();
    const release2 = clock.acquireSecond();
    const secBeforeHide = clock.second();
    vi.advanceTimersByTime(35_000);
    expect(clock.halfMinute()).toBe(halfBeforeHide);
    expect(clock.second()).toBe(secBeforeHide);
    release2();
  });
});
