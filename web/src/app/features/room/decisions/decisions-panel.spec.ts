import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { Decision } from '@domain/browser/decisions';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { SessionCall } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { DecisionCard, DecisionsPanel, type DecisionVoteEvent } from './decisions';

const ROOM = '44444444-4444-4444-8444-444444444444';

function makeDecision(
  key: string,
  question: string,
  state: Decision['state'],
  withOutcome = false
): Decision {
  return {
    id: `msg-${key}`,
    key,
    question,
    context: 'Compare options **A** and **B**.',
    mode: 'choice',
    state,
    options: [
      { id: 'opt-a', label: 'Option A', addedBy: 'm-1' },
      { id: 'opt-b', label: 'Option B', addedBy: 'm-1' },
    ],
    askAgents: true,
    closesAt: state === 'open' ? Date.now() + 3_600_000 : null,
    createdBy: 'm-1',
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now() - 60_000,
    revision: 1,
    votes:
      withOutcome || state === 'open'
        ? [
            {
              op: `v-${key}`,
              memberId: 'm-1',
              optionId: 'opt-a',
              comment: '',
              at: Date.now() - 30_000,
              counts: true,
            },
          ]
        : [],
    tally: withOutcome
      ? {
          result: 'decided',
          optionIds: ['opt-a'],
          tally: { 'opt-a': 1, 'opt-b': 0 },
          voters: 1,
          people: 1,
        }
      : {
          result: 'no-votes',
          optionIds: [],
          tally: { 'opt-a': 0, 'opt-b': 0 },
          voters: 0,
          people: 1,
        },
    settled: state !== 'open',
    verified: true,
    uncounted: 0,
  };
}

@Component({
  imports: [DecisionsPanel, DecisionCard],
  template: `
    <mr-decision-list [decisions]="decisions()" />
    @for (d of decisions(); track d.key) {
      <article
        mrDecisionCard
        [decision]="d"
        viewerId="m-1"
        ownerId="m-1"
        [taskCreated]="createdKeys().has(d.key)"
        (voted)="onVote(d, $event)"
        (toTask)="onToTask(d)"
      ></article>
    }
  `,
})
class DecisionsTestHost {
  readonly decisions = signal<readonly Decision[]>([]);
  readonly createdKeys = signal<ReadonlySet<string>>(new Set());
  readonly voteEvents: Array<{ key: string; vote: DecisionVoteEvent }> = [];
  readonly toTaskKeys: string[] = [];

  onVote(d: Decision, vote: DecisionVoteEvent): void {
    this.voteEvents.push({ key: d.key, vote });
  }

  onToTask(d: Decision): void {
    this.toTaskKeys.push(d.key);
    this.createdKeys.update(prev => {
      const next = new Set(prev);
      next.add(d.key);
      return next;
    });
  }
}

describe('DecisionsPanel & DecisionCard', () => {
  async function setup() {
    const calls: SessionCall[] = [];
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Decisions Room', newcomers: 'since' as const }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: (_roomId, call) => {
        calls.push(call);
        return Promise.resolve(undefined as never);
      },
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [DecisionsTestHost],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ROOM_ID, useValue: ROOM },
        RoomStore,
        DecisionsStore,
        BoardStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Decisions Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });

    const sidePanel = TestBed.inject(SidePanelStore);
    sidePanel.openDecisions();

    const fixture = TestBed.createComponent(DecisionsTestHost);
    return { fixture };
  }

  it('renders open & closed sections, votes, closes with SVG close button (P-26), and hides Turn into a task after click', async () => {
    const { fixture } = await setup();

    fixture.componentInstance.decisions.set([
      makeDecision('d-open', 'Which database?', 'open'),
      makeDecision('d-closed', 'Adopt Vitest?', 'closed', true),
    ]);
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('article[mrDecisionCard]').length).toBe(2);
    expect(el.querySelector('aside[mrSidePanel] button[aria-label="Close decisions"] svg')).not.toBeNull();

    // Vote on open decision
    const optBtn = el.querySelector('#decision-d-open button.mr-decision-card__vote') as HTMLButtonElement;
    optBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.voteEvents.length).toBe(1);

    // Closed decision shows "Turn into a task" once, then disappears once clicked
    const toTaskBtn = Array.from(el.querySelectorAll('#decision-d-closed button')).find(
      b => b.textContent?.trim() === 'Turn into a task'
    ) as HTMLButtonElement;
    expect(toTaskBtn).toBeDefined();
    toTaskBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.componentInstance.toTaskKeys).toEqual(['d-closed']);
    const remainingBtn = Array.from(el.querySelectorAll('#decision-d-closed button')).find(
      b => b.textContent?.trim() === 'Turn into a task'
    );
    expect(remainingBtn).toBeUndefined();
  });

  it('renders multi-select checkboxes, lets humans check/uncheck multiple options, cast, update, and clear', async () => {
    const { fixture } = await setup();
    const multi: Decision = {
      ...makeDecision('d-multi', 'Which modules?', 'open'),
      multiSelect: true,
      options: [
        { id: 'opt-a', label: 'Option A', addedBy: 'm-1' },
        { id: 'opt-b', label: 'Option B', addedBy: 'm-1' },
        { id: 'opt-c', label: 'Option C', addedBy: 'm-1' },
      ],
      votes: [],
      tally: {
        result: 'no-votes',
        optionIds: [],
        tally: { 'opt-a': 0, 'opt-b': 0, 'opt-c': 0 },
        voters: 0,
        people: 1,
      },
    };
    fixture.componentInstance.decisions.set([multi]);
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const card = el.querySelector('#decision-d-multi') as HTMLElement;
    expect(card.textContent).toContain('Select one or more');

    const checkboxes = Array.from(card.querySelectorAll('button[role="checkbox"]')) as HTMLButtonElement[];
    expect(checkboxes.length).toBe(3);
    expect(checkboxes.map(c => c.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);

    const castBtn = () =>
      Array.from(card.querySelectorAll('button')).find(
        b => b.textContent?.trim() === 'Cast vote' || b.textContent?.trim() === 'Update vote'
      ) as HTMLButtonElement | undefined;
    expect(castBtn()?.disabled).toBe(true);

    // Check Option A and Option C
    checkboxes[0].click();
    checkboxes[2].click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(checkboxes.map(c => c.getAttribute('aria-checked'))).toEqual(['true', 'false', 'true']);
    expect(fixture.componentInstance.voteEvents.length).toBe(0);
    expect(castBtn()?.disabled).toBe(false);

    // Cast multi-option vote
    castBtn()!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.voteEvents.at(-1)?.vote).toEqual({
      optionId: 'opt-a',
      optionIds: ['opt-a', 'opt-c'],
      comment: '',
    });

    // Reflect committed vote and update to ['opt-b', 'opt-c']
    fixture.componentInstance.decisions.set([
      {
        ...multi,
        votes: [
          {
            op: 'v-1',
            memberId: 'm-1',
            optionId: 'opt-a',
            optionIds: ['opt-a', 'opt-c'],
            comment: '',
            at: Date.now(),
            counts: true,
          },
        ],
        tally: {
          result: 'draw',
          optionIds: ['opt-a', 'opt-c'],
          tally: { 'opt-a': 1, 'opt-b': 0, 'opt-c': 1 },
          voters: 1,
          people: 1,
        },
      },
    ]);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(castBtn()?.textContent?.trim()).toBe('Update vote');
    expect(castBtn()?.disabled).toBe(true);

    checkboxes[0].click();
    checkboxes[1].click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(castBtn()?.disabled).toBe(false);
    castBtn()!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.voteEvents.at(-1)?.vote).toEqual({
      optionId: 'opt-b',
      optionIds: ['opt-b', 'opt-c'],
      comment: '',
    });

    // Clear vote / abstain
    const clearBtn = Array.from(card.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Clear vote'
    ) as HTMLButtonElement;
    expect(clearBtn).toBeDefined();
    clearBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.voteEvents.at(-1)?.vote).toEqual({
      optionId: null,
      optionIds: [],
      comment: '',
    });
  });
});
