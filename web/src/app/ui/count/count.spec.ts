import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Count, type CountTone } from './count';
import { CountHarness } from './count.harness';

@Component({
  imports: [Count],
  template: `<span mrCount [value]="value()" [tone]="tone()"></span>`,
})
class CountHost {
  readonly value = signal(1);
  readonly tone = signal<CountTone>('accent');
}

describe('span[mrCount]', () => {
  it('displays value, tone, and toggles bump classes on updates', async () => {
    const fixture = TestBed.createComponent(CountHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(CountHarness);

    expect(await harness.getText()).toBe('1');
    expect(await harness.hasTone('accent')).toBe(true);

    const hostEl = fixture.nativeElement.querySelector('span[mrCount]') as HTMLElement;
    expect(hostEl.classList.contains('mr-count--bump-a')).toBe(false);

    fixture.componentInstance.value.set(2);
    fixture.componentInstance.tone.set('warn');
    await fixture.whenStable();

    expect(await harness.getText()).toBe('2');
    expect(await harness.hasTone('warn')).toBe(true);
    expect(hostEl.classList.contains('mr-count--bump-a')).toBe(true);

    fixture.componentInstance.value.set(3);
    await fixture.whenStable();
    expect(hostEl.classList.contains('mr-count--bump-b')).toBe(true);
  });
});
