import { CdkConnectedOverlay } from '@angular/cdk/overlay';
import { Component, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Button } from '../button/button';
import { MenuEntry } from './menu-entry';
import { MenuOpener } from './menu-opener';
import { MenuPanel } from './menu-panel';

@Component({
  imports: [CdkConnectedOverlay, Button, MenuOpener, MenuPanel, MenuEntry],
  template: `
    <button mrButton mrMenuTrigger #trigger="mrMenuTrigger" [menu]="panel()?.ariaMenu" type="button">
      Actions
    </button>
    <ng-template
      cdkConnectedOverlay
      [cdkConnectedOverlayOrigin]="trigger.origin"
      [cdkConnectedOverlayOpen]="trigger.expanded()"
      [cdkConnectedOverlayUsePopover]="'inline'"
      [cdkConnectedOverlayHasBackdrop]="false"
      (overlayOutsideClick)="trigger.close()"
      (detach)="trigger.close()"
    >
      <div mrMenu (picked)="onPick($event)">
        <button mrMenuItem type="button" value="edit">Edit</button>
        <button mrMenuItem type="button" value="remove">Remove</button>
      </div>
    </ng-template>
  `,
})
class MenuHost {
  readonly panel = viewChild(MenuPanel<string>);
  readonly chosen = signal<string | null>(null);

  onPick(val: unknown): void {
    this.chosen.set(typeof val === 'string' ? val : null);
  }
}

describe('MenuPanel + MenuOpener + MenuEntry (M0a Aria menu inline popover spike)', () => {
  it('opens in inline popover, selects item, and closes on Escape returning focus', async () => {
    const fixture = TestBed.createComponent(MenuHost);
    await fixture.whenStable();

    const trigger = fixture.nativeElement.querySelector('button[mrMenuTrigger]') as HTMLButtonElement;
    trigger.focus();
    trigger.click();
    await fixture.whenStable();

    const menuEl = fixture.nativeElement.querySelector('[role="menu"]') as HTMLElement;
    expect(menuEl).toBeTruthy();
    const popoverPane = menuEl.closest('[popover]');
    expect(popoverPane).toBeTruthy();

    const items = Array.from(menuEl.querySelectorAll('button[mrMenuItem]')) as HTMLButtonElement[];
    expect(items.length).toBe(2);

    items[1].click();
    await fixture.whenStable();

    expect(fixture.componentInstance.chosen()).toBe('remove');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    // Reopen and close via Escape
    trigger.click();
    await fixture.whenStable();
    const reopenedMenu = fixture.nativeElement.querySelector('[role="menu"]') as HTMLElement;
    expect(reopenedMenu).toBeTruthy();
    reopenedMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });
});
