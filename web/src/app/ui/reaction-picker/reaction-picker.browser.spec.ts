import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { REACTION_EMOJI, type ReactionEmoji } from '@domain/browser/reactions';
import { ReactionPicker } from './reaction-picker';
import { ReactionPickerHarness } from './reaction-picker.harness';

@Component({
  imports: [ReactionPicker],
  template: `
    <div class="picker-host-pad">
      <button type="button" class="outside-btn">Outside</button>
      <mr-reaction-picker [(open)]="open" (picked)="picked.set($event)" />
    </div>
  `,
  styles: '.picker-host-pad { padding-block-start: 100px; }',
})
class ReactionPickerHost {
  readonly open = signal(false);
  readonly picked = signal<ReactionEmoji | null>(null);
}

describe('mr-reaction-picker', () => {
  it('opens horizontal Aria listbox, picks emoji, closes on Escape & outside click, and returns focus', async () => {
    const fixture = TestBed.createComponent(ReactionPickerHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(
      ReactionPickerHarness
    );

    const trigger = fixture.nativeElement.querySelector(
      'button.mr-reaction-picker__trigger'
    ) as HTMLButtonElement;
    trigger.focus();

    await harness.open();
    await fixture.whenStable();
    expect(await harness.isOpen()).toBe(true);

    const listbox = fixture.nativeElement.querySelector('[role="listbox"]') as HTMLElement;
    expect(listbox).toBeTruthy();
    expect(listbox.getAttribute('aria-orientation')).toBe('horizontal');
    expect(listbox.getAttribute('aria-multiselectable')).not.toBe('true');
    expect(await harness.getEmojiOptions()).toEqual([...REACTION_EMOJI]);

    // Escape closes and returns focus to trigger
    listbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        resolve();
      };
      ch.port2.postMessage(null);
    });
    expect(await harness.isOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger);

    // Pick emoji
    await harness.pickEmoji('🎉');
    await fixture.whenStable();
    expect(fixture.componentInstance.picked()).toBe('🎉');
    expect(await harness.isOpen()).toBe(false);

    // Outside click closes
    await harness.open();
    await fixture.whenStable();
    expect(await harness.isOpen()).toBe(true);
    const outside = fixture.nativeElement.querySelector('.outside-btn') as HTMLButtonElement;
    outside.click();
    await fixture.whenStable();
    expect(await harness.isOpen()).toBe(false);
  });
});
