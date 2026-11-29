import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { SegmentedRadio, type SegmentedRadioOption } from './segmented-radio';
import { SegmentedRadioHarness } from './segmented-radio.harness';

@Component({
  imports: [SegmentedRadio],
  template: `
    <mr-segmented-radio
      [options]="options"
      [(value)]="value"
      name="decision-kind"
      ariaLabel="Kind of decision"
    />
  `,
})
class RadioHost {
  readonly options: readonly SegmentedRadioOption<'choice' | 'approval'>[] = [
    { value: 'choice', label: 'Choice' },
    { value: 'approval', label: 'Approval' },
  ];
  readonly value = signal<'choice' | 'approval'>('choice');
}

describe('mr-segmented-radio', () => {
  it('renders native radios in a radiogroup and updates value on selection', async () => {
    const fixture = TestBed.createComponent(RadioHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(
      SegmentedRadioHarness
    );

    expect(await harness.getGroupLabel()).toBe('Kind of decision');
    expect(await harness.getSelectedLabel()).toBe('Choice');

    await harness.selectByText('Approval');
    await fixture.whenStable();

    expect(fixture.componentInstance.value()).toBe('approval');
    expect(await harness.getSelectedLabel()).toBe('Approval');
  });
});
