import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Spinner } from './spinner';
import { SpinnerHarness } from './spinner.harness';

@Component({
  imports: [Spinner],
  template: `<span mrSpinner></span>`,
})
class SpinnerHost {}

describe('span[mrSpinner]', () => {
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });

  it('stays aria-hidden and pauses animation when document is hidden', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    const fixture = TestBed.createComponent(SpinnerHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(SpinnerHarness);

    expect(await harness.isHiddenFromAria()).toBe(true);
    expect(await harness.isPaused()).toBe(false);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await fixture.whenStable();

    expect(await harness.isPaused()).toBe(true);
  });
});
