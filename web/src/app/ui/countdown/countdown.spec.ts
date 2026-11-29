import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { vi } from 'vitest';
import { Countdown } from './countdown';
import { CountdownHarness } from './countdown.harness';

@Component({
  imports: [Countdown],
  template: `<time mrCountdown [until]="until()"></time>`,
})
class CountdownHost {
  readonly until = signal(0);
}

describe('time[mrCountdown]', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks every second via Clock and marks is-low under 30 seconds', async () => {
    vi.useFakeTimers();
    const base = new Date('2026-11-28T12:00:00.000Z').getTime();
    vi.setSystemTime(base);

    const fixture = TestBed.createComponent(CountdownHost);
    fixture.componentInstance.until.set(base + 32_000);
    TestBed.tick();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(CountdownHarness);

    expect(await harness.getText()).toBe('0:32');
    expect(await harness.isLow()).toBe(false);

    vi.advanceTimersByTime(5_000);
    TestBed.tick();

    expect(await harness.getText()).toBe('0:27');
    expect(await harness.isLow()).toBe(true);
  });
});
