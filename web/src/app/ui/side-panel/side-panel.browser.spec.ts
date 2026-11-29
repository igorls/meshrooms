import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { SidePanel } from './side-panel';
import { SidePanelHarness } from './side-panel.harness';

@Component({
  imports: [SidePanel],
  template: `
    <button id="opener" type="button" (click)="open.set(true)">Open panel</button>
    <aside
      mrSidePanel
      heading="Room details"
      closeLabel="Close Room details"
      [open]="open()"
      (dismiss)="open.set(false)"
    >
      <p>Panel content</p>
    </aside>
  `,
})
class SidePanelHost {
  readonly open = signal(false);
}

describe('aside[mrSidePanel]', () => {
  it('focuses heading on open, closes on Escape, and restores focus to opener', async () => {
    const fixture = TestBed.createComponent(SidePanelHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(SidePanelHarness);

    expect(await harness.isOpen()).toBe(false);

    const opener = fixture.nativeElement.querySelector('#opener') as HTMLButtonElement;
    opener.focus();
    opener.click();
    await fixture.whenStable();

    expect(await harness.isOpen()).toBe(true);
    expect(await harness.getHeadingText()).toBe('Room details');
    const heading = fixture.nativeElement.querySelector('.mr-side-panel__heading') as HTMLElement;
    expect(document.activeElement).toBe(heading);

    const aside = fixture.nativeElement.querySelector('aside[mrSidePanel]') as HTMLElement;
    aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();

    expect(await harness.isOpen()).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});
