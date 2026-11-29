import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Steps, type StepItem } from './steps';
import { StepsHarness } from './steps.harness';

@Component({
  imports: [Steps],
  template: `<ol mrSteps [steps]="steps()" ariaLabel="Connection progress"></ol>`,
})
class StepsHost {
  readonly steps = signal<readonly StepItem[]>([
    { status: 'done', label: 'Copy prompt', note: 'Copied' },
    { status: 'now', label: 'Agent opens link', note: 'Listening…' },
    { status: 'todo', label: 'Agent joins room' },
  ]);
}

describe('ol[mrSteps]', () => {
  it('renders status region with done, now, todo, and bad states', async () => {
    const fixture = TestBed.createComponent(StepsHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(StepsHarness);

    expect(await harness.getRole()).toBeNull();
    expect(await harness.getStepLabels()).toEqual([
      'Copy prompt',
      'Agent opens link',
      'Agent joins room',
    ]);
    expect(await harness.getStepStatuses()).toEqual(['done', 'now', 'todo']);

    fixture.componentInstance.steps.set([
      { status: 'done', label: 'Copy prompt', note: 'Copied' },
      { status: 'bad', label: 'Link expired', note: 'Expired' },
      { status: 'todo', label: 'Agent joins room' },
    ]);
    await fixture.whenStable();
    expect(await harness.getStepStatuses()).toEqual(['done', 'bad', 'todo']);
  });
});
