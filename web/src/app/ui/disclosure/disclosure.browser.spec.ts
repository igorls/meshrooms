import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { vi } from 'vitest';
import { Disclosure } from './disclosure';
import { DisclosureHarness } from './disclosure.harness';

@Component({
  imports: [Disclosure],
  template: `
    <details mrDisclosure [(open)]="open" [revealOnHash]="hashTarget()">
      <summary>Create a room</summary>
      <div>Form body</div>
    </details>
  `,
})
class DisclosureHost {
  readonly open = signal(false);
  readonly hashTarget = signal<string | null>('create-room');
}

describe('details[mrDisclosure]', () => {
  afterEach(() => {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  });

  it('syncs open model with summary toggle and reveals on matching location hash', async () => {
    const fixture = TestBed.createComponent(DisclosureHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(DisclosureHarness);

    expect(await harness.isOpen()).toBe(false);
    await harness.toggle();
    await vi.waitFor(() => {
      expect(fixture.componentInstance.open()).toBe(true);
    });
    expect(await harness.isOpen()).toBe(true);

    fixture.componentInstance.open.set(false);
    await fixture.whenStable();
    expect(await harness.isOpen()).toBe(false);

    window.history.replaceState(null, '', '#create-room');
    window.dispatchEvent(new Event('hashchange'));
    await fixture.whenStable();
    expect(fixture.componentInstance.open()).toBe(true);
    expect(await harness.isOpen()).toBe(true);
  });
});
