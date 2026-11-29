import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Chip } from '../chip/chip';
import { ChipStrip } from './chip-strip';
import { ChipStripHarness } from './chip-strip.harness';

@Component({
  imports: [ChipStrip, Chip],
  template: `
    <mr-chip-strip label="Needs your attention">
      <button mrChip type="button" variant="suggestion">Approve invite</button>
      <button mrChip type="button" variant="issue">Review PR</button>
    </mr-chip-strip>
  `,
})
class StripHost {}

describe('mr-chip-strip', () => {
  it('renders group label and projected chips', async () => {
    const fixture = TestBed.createComponent(StripHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(ChipStripHarness);

    expect(await harness.getLabel()).toBe('Needs your attention');
    const chips = await harness.getChips();
    expect(chips.length).toBe(2);
    expect(await chips[0].getText()).toBe('Approve invite');
  });
});
