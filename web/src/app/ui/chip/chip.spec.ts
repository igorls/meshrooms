import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Chip, type ChipVariant } from './chip';
import { ChipHarness } from './chip.harness';

@Component({
  imports: [Chip],
  template: `<button mrChip type="button" [variant]="variant()" [(selected)]="selected">Design review</button>`,
})
class ChipHost {
  readonly variant = signal<ChipVariant>('toggle');
  readonly selected = signal(false);
}

describe('button[mrChip]', () => {
  it('toggles selected state and aria-pressed for toggle chips', async () => {
    const fixture = TestBed.createComponent(ChipHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(ChipHarness);

    expect(await harness.getText()).toBe('Design review');
    expect(await harness.isSelected()).toBe(false);
    expect(await harness.getAriaPressed()).toBe('false');

    await harness.click();
    await fixture.whenStable();

    expect(fixture.componentInstance.selected()).toBe(true);
    expect(await harness.isSelected()).toBe(true);
    expect(await harness.getAriaPressed()).toBe('true');

    fixture.componentInstance.variant.set('suggestion');
    await fixture.whenStable();
    expect(await harness.getAriaPressed()).toBeNull();
  });
});
