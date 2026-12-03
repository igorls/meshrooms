import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { SessionCall } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { LayoutState } from '../../../platform/layout-state';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicPicker } from '../topics/topics';
import { ThisWork } from './this-work';

const ROOM_ID_VAL = '11111111-1111-4111-8111-111111111111';
const HUMAN_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const TASK_1 = '66666666-6666-4666-8666-666666666666';
const DEC_1 = '77777777-7777-4777-8777-777777777777';

const MEMBERS: readonly BrowserMember[] = [
  { id: HUMAN_ID, name: 'Alice', role: 'human' },
  { id: AGENT_ID, name: 'Scout', role: 'agent', operatorId: HUMAN_ID },
];

@Component({
  imports: [ThisWork],
  template: `<mr-this-work [selected]="selected()" />`,
})
class ThisWorkHost {
  readonly selected = signal<{ readonly kind: 'task' | 'decision'; readonly key: string }>({
    kind: 'task',
    key: TASK_1,
  });
}

describe('ThisWork effective topic overlay & Undo (TaskDetail + DecisionDetail)', () => {
  async function setup() {
    const sessionCalls: SessionCall[] = [];
    const fakePlane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'dev-1', recent: [], name: 'Alice' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Work Room' }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () => Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: (_roomId, call) => {
        sessionCalls.push(call);
        return Promise.resolve(undefined as never);
      },
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        { provide: DATA_PLANE, useValue: fakePlane },
        { provide: ROOM_ID, useValue: ROOM_ID_VAL },
        { provide: LayoutState, useValue: { paneBeside: signal(true), coarse: signal(false) } },
        RoomStore,
        BoardStore,
        DecisionsStore,
        TopicStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pane', 'room']);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Work Room',
      memberId: HUMAN_ID,
      ownerId: HUMAN_ID,
      members: MEMBERS,
    });

    const task: Task = {
      id: TASK_1,
      title: 'Ship OAuth',
      notes: '',
      status: 'doing',
      createdBy: HUMAN_ID,
      updatedBy: HUMAN_ID,
      updatedAt: new Date(1_700_000_005_000).toISOString(),
      revision: 1,
    };
    TestBed.inject(BoardStore).apply(1, { tasks: [task], ops: [] });

    const decision: Decision = {
      key: `${HUMAN_ID}:${DEC_1}`,
      id: DEC_1,
      question: 'Use passkeys?',
      context: '',
      state: 'open',
      mode: 'choice',
      askAgents: false,
      closesAt: null,
      createdAt: 1_700_000_006_000,
      updatedAt: 1_700_000_006_000,
      revision: 1,
      createdBy: HUMAN_ID,
      options: [
        { id: 'opt-1', label: 'Yes', addedBy: HUMAN_ID },
        { id: 'opt-2', label: 'No', addedBy: HUMAN_ID },
      ],
      votes: [],
      tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 1 },
      settled: false,
      verified: true,
      uncounted: 0,
    };
    TestBed.inject(DecisionsStore).apply(1, [decision]);

    TestBed.inject(TopicStore).applyTopics(1, {
      roots: [],
      flat: [],
      counts: {
        totalTopics: 1,
        taggedItems: 2,
        untaggedItems: 0,
        activeFilter: null,
        activeMatchCount: 2,
      },
      curatedByTarget: {
        [`task:${TASK_1}`]: {
          topicTag: 'auth/oauth',
          curated: { scope: 'assign', key: `task:${TASK_1}`, by: AGENT_ID, byName: 'Scout' },
        },
        [`decision:${decision.key}`]: {
          topicTag: 'auth/oauth',
          curated: {
            scope: 'merge',
            key: 'legacy-auth',
            by: AGENT_ID,
            byName: 'Scout',
            previousTag: 'legacy-auth',
          },
        },
      },
    });

    const fixture = TestBed.createComponent(ThisWorkHost);
    await fixture.whenStable();
    return { fixture, sessionCalls, decisionKey: decision.key };
  }

  it('shows curated effective topic & Undo in TaskDetail and dispatches assignTopic when a human edits an overlaid task topic', async () => {
    const { fixture, sessionCalls } = await setup();

    const picker = fixture.debugElement.query(By.directive(TopicPicker)).componentInstance as TopicPicker;
    expect(picker.value()).toBe('auth/oauth');

    const undoBtn = fixture.nativeElement.querySelector('.mr-task-detail__topic-undo') as HTMLButtonElement | null;
    expect(undoBtn?.textContent?.trim()).toBe('Undo');
    undoBtn?.click();
    await fixture.whenStable();
    expect(sessionCalls).toContainEqual({
      kind: 'undoTopic',
      scope: 'assign',
      key: `task:${TASK_1}`,
    });

    // Human edits topic via picker -> updates task CRDT AND writes human assignTopic overlay so Curator cannot shadow it
    picker.value.set('billing');
    await fixture.whenStable();
    expect(sessionCalls.some(c => c.kind === 'changeTask' && c.change.topicTag === 'billing')).toBe(true);
    expect(sessionCalls).toContainEqual({
      kind: 'assignTopic',
      targetKind: 'task',
      targetId: TASK_1,
      topicTag: 'billing',
    });
  });

  it('shows curated effective topic & merge-scoped Undo in DecisionDetail even when raw decision has no topicTag', async () => {
    const { fixture, sessionCalls, decisionKey } = await setup();
    fixture.componentInstance.selected.set({ kind: 'decision', key: decisionKey });
    await fixture.whenStable();

    const topicText = (fixture.nativeElement.querySelector('.mr-decision-detail__topic') as HTMLElement | null)?.textContent;
    expect(topicText).toContain('auth');

    const undoBtn = fixture.nativeElement.querySelector('.mr-decision-detail__topic-undo') as HTMLButtonElement | null;
    expect(undoBtn?.textContent?.trim()).toBe('Undo');
    undoBtn?.click();
    await fixture.whenStable();
    expect(sessionCalls).toContainEqual({
      kind: 'undoTopic',
      scope: 'merge',
      key: 'legacy-auth',
    });
  });
});
