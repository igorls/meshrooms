import { Component, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { MentionAutocomplete } from './mention-autocomplete';
import {
  MentionAutocompleteHarness,
  MentionListHarness,
} from './mention-autocomplete.harness';
import {
  buildMentionOptions,
  type MentionOption,
  type MentionParticipant,
} from './mention-autocomplete.model';
import { MentionList } from './mention-list';

const PARTICIPANTS: readonly MentionParticipant[] = [
  { id: 'u1', name: 'Igor', role: 'human', machine: 'Mac' },
  { id: 'a1', name: 'Grok', role: 'agent', operatorId: 'u1' },
  { id: 'a2', name: 'Codex', role: 'agent', operatorId: 'u1' },
];

@Component({
  imports: [MentionAutocomplete, MentionList],
  template: `
    <div class="mention-host-box">
      @if (ta.open()) {
        <ul
          mrMentionList
          [options]="ta.filteredOptions()"
          [activeIndex]="ta.activeIndex()"
          [listId]="listId"
          (picked)="ta.choose($event)"
        ></ul>
      }
      <textarea
        #ta="mrMentionAutocomplete"
        mrMentionAutocomplete
        [options]="options"
        [listId]="listId"
        [value]="draft()"
        (input)="onInput($event)"
        (draftChange)="draft.set($event)"
        (chose)="lastChosen.set($event)"
      ></textarea>
    </div>
  `,
  styles: '.mention-host-box { position: relative; margin-block-start: 200px; }',
})
class MentionHost {
  readonly listId = 'test-mention-list';
  readonly options = buildMentionOptions(PARTICIPANTS, 'u1');
  readonly draft = signal('');
  readonly lastChosen = signal<MentionOption | null>(null);
  readonly mention = viewChild.required<MentionAutocomplete>('ta');

  onInput(event: Event): void {
    this.draft.set((event.target as HTMLTextAreaElement).value);
  }
}

describe('textarea[mrMentionAutocomplete] + ul[mrMentionList]', () => {
  it('opens on @, includes @agents, caps query at 32 chars, and inserts on Enter/Arrow navigation', async () => {
    const fixture = TestBed.createComponent(MentionHost);
    await fixture.whenStable();
    const loader = TestbedHarnessEnvironment.loader(fixture);
    const inputHarness = await loader.getHarness(MentionAutocompleteHarness);

    const ta = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
    ta.focus();
    ta.value = 'Hey @';
    ta.setSelectionRange(5, 5);
    ta.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    expect(await inputHarness.isExpanded()).toBe(true);
    const listHarness = await loader.getHarness(MentionListHarness);
    expect(await listHarness.getOptionLabels()).toEqual(['@Grok', '@Codex', '@agents']);
    expect(await listHarness.getActiveIndex()).toBe(0);
    expect(await inputHarness.getActiveDescendant()).toBe('test-mention-list-option-0');

    // ArrowDown moves activedescendant to @Codex
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await fixture.whenStable();
    expect(await listHarness.getActiveIndex()).toBe(1);
    expect(await inputHarness.getActiveDescendant()).toBe('test-mention-list-option-1');

    // ArrowDown again moves to @agents
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await fixture.whenStable();
    expect(await listHarness.getActiveIndex()).toBe(2);

    // Enter chooses @agents and closes
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.draft()).toBe('Hey @agents ');
    expect(fixture.componentInstance.lastChosen()?.key).toBe('agents');
    expect(await inputHarness.isExpanded()).toBe(false);

    // Query > 32 chars closes popup
    const longQuery = '@' + 'a'.repeat(33);
    ta.value = longQuery;
    ta.setSelectionRange(longQuery.length, longQuery.length);
    ta.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(await inputHarness.isExpanded()).toBe(false);
  });

  it('closes on Escape and supports start() helper', async () => {
    const fixture = TestBed.createComponent(MentionHost);
    await fixture.whenStable();
    const loader = TestbedHarnessEnvironment.loader(fixture);
    const inputHarness = await loader.getHarness(MentionAutocompleteHarness);

    fixture.componentInstance.mention().start();
    await fixture.whenStable();
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        resolve();
      };
      ch.port2.postMessage(null);
    });
    await fixture.whenStable();

    expect(fixture.componentInstance.draft()).toBe('@');
    expect(await inputHarness.isExpanded()).toBe(true);

    const ta = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;
    const printable = new KeyboardEvent('keydown', { key: 'a', cancelable: true, bubbles: true });
    ta.dispatchEvent(printable);
    expect(printable.defaultPrevented).toBe(false);

    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(await inputHarness.isExpanded()).toBe(false);

    const closedKey = new KeyboardEvent('keydown', { key: 'H', cancelable: true, bubbles: true });
    ta.dispatchEvent(closedKey);
    expect(closedKey.defaultPrevented).toBe(false);
  });
});
