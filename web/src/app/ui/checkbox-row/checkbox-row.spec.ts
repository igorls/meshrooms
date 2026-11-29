import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { CheckboxRow } from './checkbox-row';
import { CheckboxRowHarness } from './checkbox-row.harness';

@Component({
  imports: [CheckboxRow],
  template: `
    <!-- eslint-disable-next-line @angular-eslint/template/label-has-associated-control -->
    <label mrCheckboxRow [(checked)]="checked" [disabled]="disabled()">
      <strong>Start at login</strong>
      <span>Runs in the background when you sign in.</span>
    </label>
  `,
})
class CheckboxHost {
  readonly checked = signal(false);
  readonly disabled = signal(false);
}

describe('label[mrCheckboxRow]', () => {
  it('syncs checked model with native checkbox', async () => {
    const fixture = TestBed.createComponent(CheckboxHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(CheckboxRowHarness);

    expect(await harness.isChecked()).toBe(false);
    await harness.toggle();
    await fixture.whenStable();

    expect(fixture.componentInstance.checked()).toBe(true);
    expect(await harness.isChecked()).toBe(true);

    fixture.componentInstance.disabled.set(true);
    await fixture.whenStable();
    expect(await harness.isDisabled()).toBe(true);
  });
});
