import { By } from '@angular/platform-browser';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { SessionCall } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TopicStore } from '../../../state/room/topic-store';
import { TaskBoard } from './board';
import { TaskCard } from './task-card';

const ROOM = '55555555-5555-4555-8555-555555555555';

function makeAgents(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `a-${String(i + 1)}`,
    name: `Agent ${String(i + 1)}`,
    role: 'agent' as const,
    operatorId: 'm-1',
  }));
}

function makeTasksForAgents(count: number, now: number): Task[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${String(i + 1)}`,
    title: `Task ${String(i + 1)}`,
    notes: '',
    status: i === 0 ? 'done' : 'todo',
    assigneeId: `a-${String(i + 1)}`,
    createdBy: 'm-1',
    updatedBy: 'm-1',
    updatedAt: new Date(now - i * 1000).toISOString(),
    revision: 1,
    ...(i === 0 ? {} : { issue: 'https://github.com/wormdb/meshrooms/issues/42' }),
  }));
}

describe('TaskBoard, TaskCard, TaskIssue, IssueChip', () => {
  beforeAll(() => {
    // A card's topic tag reads the pointer kind, which jsdom has no media queries for.
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: () => ({
          matches: false,
          media: '',
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }),
      });
    }
  });

  async function setup() {
    const calls: SessionCall[] = [];
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Board Room', historyForNewcomers: true }),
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
      imports: [TaskBoard],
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
        BoardStore,
        PresenceStore,
        TopicStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    const boardStore = TestBed.inject(BoardStore);
    const prefs = TestBed.inject(PrefsStore);
    const sidePanel = TestBed.inject(SidePanelStore);
    sidePanel.openTasks();
    const fixture = TestBed.createComponent(TaskBoard);
    const topicStore = TestBed.inject(TopicStore);
    return { fixture, roomStore, boardStore, prefs, calls, topicStore };
  }

  it('uses SegmentedToggle up to 6 agents and switches to custom mr-select filter past 6 agents (P-14, D15)', async () => {
    const { fixture, roomStore, boardStore } = await setup();
    const now = Date.now();

    roomStore.applyStatus(1, {
      title: 'Board Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }, ...makeAgents(4)],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: ['wormdb/meshrooms'],
      claims: [],
      agentInvites: [],
    });
    boardStore.apply(1, { tasks: makeTasksForAgents(4, now), ops: [] });
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('select')).toBeNull();
    expect(el.querySelector('.mr-task-board__agent-filter mr-select')).toBeNull();
    expect(el.querySelector('mr-segmented-toggle')?.textContent).toContain('Agent 4');

    // Expand to 7 agents with tasks -> SegmentedToggle keeps All/Mine/Unassigned + mr-select dropdown appears
    roomStore.applyStatus(2, {
      title: 'Board Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }, ...makeAgents(7)],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: ['wormdb/meshrooms'],
      claims: [],
      agentInvites: [],
    });
    boardStore.apply(2, { tasks: makeTasksForAgents(7, now), ops: [] });
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('.mr-task-board__agent-filter mr-select')).not.toBeNull();
    expect(el.querySelector('mr-issue-chip')?.textContent).toContain('wormdb/meshrooms#42');
  });

  it('creates tasks with issue link preview and persists Done fold state via PrefsStore', async () => {
    const { fixture, roomStore, boardStore, prefs, calls } = await setup();
    const now = Date.now();
    roomStore.applyStatus(1, {
      title: 'Board Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }, ...makeAgents(1)],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: ['wormdb/meshrooms'],
      claims: [],
      agentInvites: [],
    });
    boardStore.apply(1, { tasks: makeTasksForAgents(1, now), ops: [] });
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const input = el.querySelector('.mr-task-board__input') as HTMLInputElement;
    input.value = 'wormdb/meshrooms#99';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector('.mr-task-board__hint')?.textContent).toContain('wormdb/meshrooms#99');

    (el.querySelector('.mr-task-board__add') as HTMLFormElement).dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(calls.some(c => c.kind === 'changeTask')).toBe(true);

    // Done fold toggle writes PrefsStore.boardDone
    const disclosureBtn = el.querySelector('button.mr-task-board__disclosure') as HTMLButtonElement;
    const before = prefs.boardDone();
    disclosureBtn.click();
    fixture.detectChanges();
    expect(prefs.boardDone()).toBe(!before);
  });

  it('shows each task’s topic, follows the room’s shown topic, and adds and moves tasks within topics', async () => {
    const { fixture, roomStore, boardStore, calls, topicStore } = await setup();
    const now = Date.now();
    roomStore.applyStatus(1, {
      title: 'Board Room',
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
    const task = (id: string, title: string, topicTag?: string): Task => ({
      id,
      title,
      notes: '',
      status: 'todo',
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: new Date(now).toISOString(),
      revision: 1,
      ...(topicTag ? { topicTag } : {}),
    });
    boardStore.apply(1, {
      tasks: [
        task('t-1', 'Board header', 'room-ui'),
        task('t-2', 'Card badge', 'room-ui/board'),
        task('t-3', 'Relay quota', 'infra'),
        task('t-4', 'Untagged'),
      ],
      ops: [],
    });
    topicStore.addDraftTopic('room-ui/board');
    topicStore.addDraftTopic('infra');
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const titles = () =>
      [...el.querySelectorAll('.mr-task-card__title')].map(b => b.textContent?.trim() ?? '');
    const badgeOf = (title: string) =>
      [...el.querySelectorAll('li.mr-task-card')]
        .find(li => li.querySelector('.mr-task-card__title')?.textContent?.trim() === title)
        ?.querySelector('mr-topic-badge') ?? null;

    // Every topic shown: each tagged card carries its topic, and the board offers a topic filter.
    expect(titles()).toEqual(['Board header', 'Card badge', 'Relay quota', 'Untagged']);
    expect(badgeOf('Card badge')?.textContent).toContain('board');
    expect(badgeOf('Untagged')).toBeNull();
    expect(el.querySelector('.mr-task-board__topic-filter mr-select')).not.toBeNull();

    // The room shows one topic: the board keeps that topic's tasks and those of the topics inside it.
    topicStore.setActiveTopic('room-ui');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(titles()).toEqual(['Board header', 'Card badge']);
    // The shown topic isn't repeated on its own cards; a topic inside it still is.
    expect(badgeOf('Board header')).toBeNull();
    expect(badgeOf('Card badge')).not.toBeNull();

    // A new task goes in the shown topic, and the hint says so.
    const input = el.querySelector('.mr-task-board__input') as HTMLInputElement;
    input.value = 'Topic select';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector('.mr-task-board__hint')?.textContent).toContain('room-ui');
    (el.querySelector('.mr-task-board__add') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    const added = calls.find(c => c.kind === 'changeTask' && !c.current);
    expect(added?.kind === 'changeTask' ? added.change : undefined).toEqual(
      expect.objectContaining({ title: 'Topic select', topicTag: 'room-ui' })
    );

    // A topic picked on a card changes that task's tag.
    const card = fixture.debugElement
      .queryAll(By.directive(TaskCard))
      .find(d => (d.componentInstance as TaskCard).task().id === 't-1');
    (card?.componentInstance as TaskCard).topicChanged.emit({ task: task('t-1', 'Board header', 'room-ui'), topicTag: 'infra' });
    await fixture.whenStable();
    const moved = calls.find(c => c.kind === 'changeTask' && c.current?.id === 't-1');
    expect(moved?.kind === 'changeTask' ? moved.change : undefined).toEqual({ topicTag: 'infra' });

    // The moved task stays on the board, now tagged with its new topic, until another topic is shown.
    boardStore.apply(2, {
      tasks: [
        task('t-1', 'Board header', 'infra'),
        task('t-2', 'Card badge', 'room-ui/board'),
        task('t-3', 'Relay quota', 'infra'),
        task('t-4', 'Untagged'),
      ],
      ops: [],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(titles()).toContain('Board header');
    expect(badgeOf('Board header')?.textContent).toContain('infra');
    topicStore.setActiveTopic('infra');
    fixture.detectChanges();
    await fixture.whenStable();
    topicStore.setActiveTopic('room-ui');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(titles()).not.toContain('Board header');
  });
});
