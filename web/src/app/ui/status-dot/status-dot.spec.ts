import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { StatusDot, type StatusDotState } from './status-dot';
import { StatusDotHarness } from './status-dot.harness';

@Component({
  imports: [StatusDot],
  template: `<span mrStatusDot [state]="state()" [quiet]="quiet()"></span>`,
})
class DotHost {
  readonly state = signal<StatusDotState>('working');
  readonly quiet = signal(false);
}

describe('span[mrStatusDot]', () => {
  it('stays aria-hidden and reflects state and quiet classes', async () => {
    const fixture = TestBed.createComponent(DotHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(StatusDotHarness);

    expect(await harness.isHiddenFromAria()).toBe(true);
    expect(await harness.hasState('working')).toBe(true);
    expect(await harness.isQuiet()).toBe(false);

    fixture.componentInstance.state.set('idle');
    fixture.componentInstance.quiet.set(true);
    await fixture.whenStable();

    expect(await harness.hasState('idle')).toBe(true);
    expect(await harness.isQuiet()).toBe(true);
  });
});
