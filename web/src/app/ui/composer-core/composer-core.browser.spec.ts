import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import type { MentionParticipant } from '../mention-autocomplete/mention-autocomplete.model';
import { ComposerCore } from './composer-core';
import { ComposerCoreHarness } from './composer-core.harness';

const PARTICIPANTS: readonly MentionParticipant[] = [
  { id: 'u1', name: 'Igor', role: 'human' },
  { id: 'a1', name: 'Grok', role: 'agent', operatorId: 'u1' },
];

@Component({
  imports: [ComposerCore],
  template: `
    <div class="composer-host-pad">
      <mr-composer-core
        [(text)]="text"
        [participants]="participants"
        viewerId="u1"
        inputLabel="Message Design review"
        sendLabel="Send"
        [coarsePointer]="coarse()"
        (send)="sent.push(text())"
        (filesChosen)="droppedFiles.push($event)"
      />
    </div>
  `,
  styles: '.composer-host-pad { padding-block-start: 160px; }',
})
class ComposerHost {
  readonly participants = PARTICIPANTS;
  readonly text = signal('');
  readonly coarse = signal<boolean | null>(false);
  readonly sent: string[] = [];
  readonly droppedFiles: File[][] = [];
}

describe('mr-composer-core', () => {
  it('auto-grows textarea and respects Enter / Shift+Enter / IME / coarse-pointer rules', async () => {
    const fixture = TestBed.createComponent(ComposerHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(ComposerCoreHarness);
    const ta = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;

    const singleHeight = ta.getBoundingClientRect().height;
    await harness.setValue('Line 1\nLine 2\nLine 3\nLine 4');
    await fixture.whenStable();
    expect(ta.getBoundingClientRect().height).toBeGreaterThan(singleHeight);

    // Shift+Enter does NOT send
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.sent.length).toBe(0);

    // IME composing (isComposing or keyCode 229) does NOT send
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.sent.length).toBe(0);

    const ime229 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(ime229, 'keyCode', { value: 229 });
    ta.dispatchEvent(ime229);
    await fixture.whenStable();
    expect(fixture.componentInstance.sent.length).toBe(0);

    // Coarse pointer Enter=newline rule does NOT send
    fixture.componentInstance.coarse.set(true);
    await fixture.whenStable();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.sent.length).toBe(0);

    // Fine pointer plain Enter DOES send
    fixture.componentInstance.coarse.set(false);
    await fixture.whenStable();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.sent).toEqual(['Line 1\nLine 2\nLine 3\nLine 4']);
  });

  it('consumes Enter in mention popup before submitting and handles file paste & drop', async () => {
    const fixture = TestBed.createComponent(ComposerHost);
    await fixture.whenStable();
    const ta = fixture.nativeElement.querySelector('textarea') as HTMLTextAreaElement;

    ta.focus();
    ta.value = '@G';
    ta.setSelectionRange(2, 2);
    ta.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    expect(fixture.nativeElement.querySelector('ul[mrMentionList]')).toBeTruthy();

    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await fixture.whenStable();
    expect(fixture.componentInstance.text()).toBe('@Grok ');
    expect(fixture.componentInstance.sent.length).toBe(0);

    // File paste
    const dtPaste = new DataTransfer();
    dtPaste.items.add(new File(['hello'], 'note.txt', { type: 'text/plain' }));
    const pasteEvt = new ClipboardEvent('paste', { clipboardData: dtPaste, bubbles: true, cancelable: true });
    ta.dispatchEvent(pasteEvt);
    await fixture.whenStable();
    expect(fixture.componentInstance.droppedFiles.length).toBe(1);
    expect(fixture.componentInstance.droppedFiles[0][0].name).toBe('note.txt');

    // File drop
    const host = fixture.nativeElement.querySelector('mr-composer-core') as HTMLElement;
    const dtDrop = new DataTransfer();
    dtDrop.items.add(new File(['img'], 'shot.png', { type: 'image/png' }));
    const dropEvt = new DragEvent('drop', { dataTransfer: dtDrop, bubbles: true, cancelable: true });
    host.dispatchEvent(dropEvt);
    await fixture.whenStable();
    expect(fixture.componentInstance.droppedFiles.length).toBe(2);
    expect(fixture.componentInstance.droppedFiles[1][0].name).toBe('shot.png');
  });
});
