import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { vi } from 'vitest';
import { TimeAgo, type TimeAgoCadence, type TimeAgoStyle } from './time-ago';
import { TimeAgoHarness } from './time-ago.harness';

@Component({
  imports: [TimeAgo],
  template: `<time mrTimeAgo [at]="at()" [format]="format()" [cadence]="cadence()"></time>`,
})
class TimeAgoHost {
  readonly at = signal(0);
  readonly format = signal<TimeAgoStyle>('ago');
  readonly cadence = signal<TimeAgoCadence>('halfMinute');
}

describe('time[mrTimeAgo]', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats relative time from Clock + Copy + Formatters and updates on halfMinute ticks', async () => {
    vi.useFakeTimers();
    const base = new Date('2026-11-28T12:00:00.000Z').getTime();
    vi.setSystemTime(base);

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            time: {
              justNow: 'just now',
              minutesAgo: { one: '{n} min ago', other: '{n} min ago' },
              hoursAgo: { one: '{n} hr ago', other: '{n} hr ago' },
            },
          }),
          detectLanguage: false,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);

    const fixture = TestBed.createComponent(TimeAgoHost);
    fixture.componentInstance.at.set(base - 35_000);
    TestBed.tick();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(TimeAgoHarness);

    expect(await harness.getText()).toBe('just now');
    expect(await harness.getDatetime()).toBe(new Date(base - 35_000).toISOString());

    vi.advanceTimersByTime(30_000);
    TestBed.tick();
    expect(await harness.getText()).toBe('1 min ago');

    fixture.componentInstance.at.set(base - 3 * 3_600_000);
    TestBed.tick();
    expect(await harness.getText()).toBe('3 hr ago');
  });
});
