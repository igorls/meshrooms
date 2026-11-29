import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { MemberMenu } from './member-menu';
import { MemberMenuHarness } from './member-menu.harness';
import type { MemberMenuAction, MemberMenuTarget } from './member-menu.model';

@Component({
  imports: [MemberMenu],
  template: `
    <div class="menu-host-pad">
      <mr-member-menu
        [member]="member"
        [actions]="actions"
        (chose)="chosen.set($event)"
      />
    </div>
  `,
  styles: '.menu-host-pad { padding: 80px; }',
})
class MemberMenuHost {
  readonly member: MemberMenuTarget = { id: 'm1', name: 'Grok' };
  readonly actions: readonly MemberMenuAction[] = [
    { id: 'rename', label: 'Rename' },
    { id: 'avatar', label: 'Change picture' },
    { id: 'remove', label: 'Remove agent', tone: 'danger' },
  ];
  readonly chosen = signal<string | null>(null);
}

describe('mr-member-menu', () => {
  it('exposes Actions for <name> trigger, navigates Arrow, Home, End, and Escape, and returns focus', async () => {
    const fixture = TestBed.createComponent(MemberMenuHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(MemberMenuHarness);

    const triggerEl = fixture.nativeElement.querySelector(
      'button[mrMenuTrigger]'
    ) as HTMLButtonElement;
    expect(triggerEl.getAttribute('aria-label')).toBe('Actions for Grok');

    // ArrowDown opens menu on first item
    triggerEl.focus();
    triggerEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await fixture.whenStable();
    expect(await harness.isExpanded()).toBe(true);

    const menuEl = fixture.nativeElement.querySelector('[role="menu"]') as HTMLElement;
    const items = Array.from(menuEl.querySelectorAll('button[mrMenuItem]')) as HTMLButtonElement[];
    expect(items.length).toBe(3);
    expect(document.activeElement).toBe(items[0]);

    // End jumps to last item, Home jumps back to first item
    menuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await fixture.whenStable();
    expect(document.activeElement).toBe(items[2]);

    menuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await fixture.whenStable();
    expect(document.activeElement).toBe(items[0]);

    // Escape closes and returns focus to trigger
    menuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(await harness.isExpanded()).toBe(false);
    expect(document.activeElement).toBe(triggerEl);

    // ArrowUp opens at last item
    triggerEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    await fixture.whenStable();
    const reopenedItems = Array.from(
      fixture.nativeElement.querySelectorAll('button[mrMenuItem]')
    ) as HTMLButtonElement[];
    expect(document.activeElement).toBe(reopenedItems[2]);

    // Click item emits action id and closes
    reopenedItems[2].click();
    await fixture.whenStable();
    expect(fixture.componentInstance.chosen()).toBe('remove');
    expect(await harness.isExpanded()).toBe(false);
    expect(document.activeElement).toBe(triggerEl);
  });
});
