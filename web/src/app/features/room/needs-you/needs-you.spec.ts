import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import type { AttentionState } from '../../../state/room/attention-store';
import { NeedsYou } from './needs-you';

@Component({
  imports: [NeedsYou],
  template: `
    <mr-needs-you
      [attention]="attention()"
      [members]="members()"
      (openMessage)="openedMessages.push($event)"
      (openDecision)="openedDecisions.push($event.id)"
      (openTask)="openedTasks.push($event.id)"
      (clearAll)="cleared = cleared + 1"
    />
  `,
})
class NeedsYouHost {
  readonly attention = signal<AttentionState>({ messages: [], decisions: [], tasks: [] });
  readonly members = signal<readonly BrowserMember[]>([
    { id: 'm-ada', name: 'Ada', role: 'agent' },
    { id: 'm-grace', name: 'Grace', role: 'human' },
  ]);

  readonly openedMessages: string[] = [];
  readonly openedDecisions: string[] = [];
  readonly openedTasks: string[] = [];
  cleared = 0;
}

describe('mr-needs-you', () => {
  async function setup() {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(NeedsYouHost);
    await fixture.whenStable();
    return fixture;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders message, decision, and task chips, emits actions, and rate-limits polite announcements to 30s', async () => {
    const fixture = await setup();
    const host = fixture.componentInstance;
    const now = Date.now();

    const dec: Decision = {
      key: 'm-grace:d-1',
      id: 'd-1',
      question: 'Ship M4?',
      context: '',
      state: 'open',
      mode: 'choice',
      askAgents: false,
      closesAt: null,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      revision: 1,
      createdBy: 'm-grace',
      options: [
        { id: 'o-1', label: 'Yes', addedBy: 'm-grace' },
        { id: 'o-2', label: 'No', addedBy: 'm-grace' },
      ],
      votes: [],
      tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 1 },
      settled: false,
      verified: true,
      uncounted: 0,
    };
    const task: Task = {
      id: 't-1',
      title: 'Fix CSS logical properties',
      notes: '',
      status: 'done',
      assigneeId: 'm-ada',
      finished: { by: 'm-ada', at: new Date(now - 5_000).toISOString(), revision: 2 },
      createdBy: 'm-grace',
      updatedBy: 'm-ada',
      updatedAt: new Date(now - 5_000).toISOString(),
      revision: 2,
    };

    host.attention.set({
      messages: [],
      decisions: [dec],
      tasks: [],
    });
    await fixture.whenStable();

    const status = fixture.nativeElement.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(status.textContent).toContain('1 thing needs you');

    vi.advanceTimersByTime(10_000);
    host.attention.set({ messages: [], decisions: [dec], tasks: [task] });
    await fixture.whenStable();
    expect(status.textContent).toContain('1 thing needs you');

    vi.advanceTimersByTime(25_000);
    host.attention.set({
      messages: [{ id: 'msg-1', memberId: 'm-ada', how: 'mention' }],
      decisions: [dec],
      tasks: [task],
    });
    await fixture.whenStable();
    expect(status.textContent).toContain('3 things need you');

    const chips = fixture.nativeElement.querySelectorAll('mr-attention-chip button');
    expect(chips.length).toBe(3);

    (chips[0] as HTMLButtonElement).click();
    (chips[1] as HTMLButtonElement).click();
    (chips[2] as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(host.openedMessages).toEqual(['msg-1']);
    expect(host.openedDecisions).toEqual(['d-1']);
    expect(host.openedTasks).toEqual(['t-1']);

    const clearBtn = fixture.nativeElement.querySelector('.mr-needs-you__clear') as HTMLButtonElement;
    clearBtn.click();
    await fixture.whenStable();
    expect(host.cleared).toBe(1);
  });
});
