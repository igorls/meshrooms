import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { TaskBody } from '@domain/browser/board';
import { decisionTaskTitle, type Decision } from '@domain/browser/decisions';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { RECENT_DONE_MS } from '@domain/browser/work-pane';
import { formatMessageThreadId, formatTaskThreadId } from '@domain/browser/work-threads';
import { parseMarkdown } from '@domain/markdown';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { MessageRowView, SessionCall } from '../../../data-plane/protocol.model';
import { Clock } from '../../../platform/clock';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { AttentionStore } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { ThreadStore } from '../../../state/room/thread-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { ThisWork } from './this-work';

const ROOM = '22222222-2222-4222-8222-222222222222';

function makeTask(id: string, title: string, status: Task['status'], updatedAt: number, assigneeId?: string): Task {
  return {
    id,
    title,
    notes: 'Check criteria',
    status,
    assigneeId,
    createdBy: 'm-1',
    updatedBy: 'm-1',
    updatedAt: new Date(updatedAt).toISOString(),
    revision: 1,
  };
}

function makeDecision(key: string, question: string, state: Decision['state'] = 'open'): Decision {
  return {
    id: `msg-${key}`,
    key,
    question,
    context: '',
    mode: 'choice',
    state,
    options: [
      { id: 'opt-a', label: 'Option A', addedBy: 'm-1' },
      { id: 'opt-b', label: 'Option B', addedBy: 'm-1' },
    ],
    askAgents: true,
    closesAt: Date.now() + 3_600_000,
    createdBy: 'm-1',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    revision: 1,
    votes: [],
    tally: {
      result: state === 'closed' ? 'decided' : 'no-votes',
      optionIds: state === 'closed' ? ['opt-a'] : [],
      tally: state === 'closed' ? { 'opt-a': 1, 'opt-b': 0 } : {},
      voters: state === 'closed' ? 1 : 0,
      people: 1,
    },
    settled: state === 'closed',
    verified: true,
    uncounted: 0,
  };
}

describe('ThisWork, WorkList, TaskDetail, DecisionDetail', () => {
  const halfMinuteSig = signal(Date.now());

  beforeEach(() => {
    halfMinuteSig.set(Date.now());
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
  });

  async function setup(options: { failChangeTask?: boolean } = {}) {
    const calls: SessionCall[] = [];
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Work Room', historyForNewcomers: true }),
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
        if (options.failChangeTask && call.kind === 'changeTask') {
          return Promise.reject(new Error(''));
        }
        return Promise.resolve(undefined as never);
      },
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    const fakeClock = {
      minute: halfMinuteSig.asReadonly(),
      halfMinute: halfMinuteSig.asReadonly(),
      second: halfMinuteSig.asReadonly(),
      acquireSecond: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [ThisWork],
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
        { provide: Clock, useValue: fakeClock },
        RoomStore,
        BoardStore,
        DecisionsStore,
        AttentionStore,
        ThreadStore,
        TimelineStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Work Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'm-2', name: 'Scout', role: 'agent', operatorId: 'm-1' },
      ],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });

    const boardStore = TestBed.inject(BoardStore);
    const decisionsStore = TestBed.inject(DecisionsStore);
    const attentionStore = TestBed.inject(AttentionStore);
    const threadStore = TestBed.inject(ThreadStore);
    const timelineStore = TestBed.inject(TimelineStore);
    const sidePanel = TestBed.inject(SidePanelStore);
    const fixture = TestBed.createComponent(ThisWork);

    return { fixture, boardStore, decisionsStore, attentionStore, threadStore, timelineStore, sidePanel, calls };
  }

  it('orders groups per #175, previews 5 todo items with expansion, and renders Your vote badge', async () => {
    const { fixture, boardStore, decisionsStore, sidePanel } = await setup();
    const now = halfMinuteSig();

    const tasks: Task[] = [
      makeTask('t-doing', 'Ship release', 'doing', now - 10_000, 'm-2'),
      makeTask('t-done-recent', 'Recent task', 'done', now - 30_000, 'm-1'),
      makeTask('t-done-old', 'Expired done task', 'done', now - RECENT_DONE_MS - 60_000),
      ...Array.from({ length: 7 }, (_, i) =>
        makeTask(`t-todo-${String(i + 1)}`, `Todo item ${String(i + 1)}`, 'todo', now - i * 1000)
      ),
    ];
    boardStore.apply(1, { tasks, ops: [] });
    decisionsStore.apply(1, [makeDecision('dec-1', 'Pick API shape', 'open')]);
    sidePanel.openWork();

    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const headings = Array.from(el.querySelectorAll('.mr-work-list__group > h3')).map(h =>
      Array.from(h.querySelectorAll('span'))
        .map(s => s.textContent?.trim())
        .join(' ')
    );
    expect(headings).toEqual([
      'In progress 1',
      'Open decisions 1',
      'To do 7',
      'Finished in the last 3 days 1',
    ]);
    expect(el.textContent).not.toContain('Expired done task');
    expect(el.textContent).toContain('Your vote');

    const expandBtn = el.querySelector('.mr-work-list__more') as HTMLButtonElement;
    expect(expandBtn.textContent?.trim()).toBe('Show all 7');
    expect(el.querySelectorAll('#work-group-todo ~ ul .mr-work-row').length).toBe(5);

    expandBtn.click();
    fixture.detectChanges();
    expect(expandBtn.textContent?.trim()).toBe('Show fewer');
    expect(el.querySelectorAll('#work-group-todo ~ ul .mr-work-row').length).toBe(7);
  });

  it('opens TaskDetail with h3 focus, shows P-5 inline error on failed move, and focuses row on back or first row on removal', async () => {
    const { fixture, boardStore, sidePanel } = await setup({ failChangeTask: true });
    const now = halfMinuteSig();
    const op: TaskBody = {
      kind: 'task',
      roomId: ROOM,
      id: 'op-1',
      deviceId: 'd-1',
      memberId: 'm-1',
      at: now - 30_000,
      taskId: 't-1',
      revision: 1,
      title: 'Fix sidebar header',
      notes: 'Preserve order',
      status: 'doing',
      assigneeId: 'm-1',
    };
    const t1 = makeTask('t-1', 'Fix sidebar header', 'doing', now - 30_000, 'm-1');
    const t2 = makeTask('t-2', 'Write docs', 'todo', now - 60_000);
    boardStore.apply(1, { tasks: [t1, t2], ops: [op] });
    sidePanel.openWork();

    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const firstBtn = el.querySelector('button[data-work="task:t-1"]') as HTMLButtonElement;
    firstBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();

    // Detail h3 focuses on open
    const h3 = el.querySelector('mr-task-detail h3') as HTMLElement;
    expect(h3.textContent?.trim()).toBe('Fix sidebar header');
    expect(document.activeElement).toBe(h3);

    // P-5 inline error on failed SegmentedToggle status move
    const doneSeg = Array.from(el.querySelectorAll('mr-segmented-toggle button')).find(
      b => b.textContent?.trim() === 'Done'
    ) as HTMLButtonElement;
    doneSeg.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const errNotice = el.querySelector('[mrNotice][role="alert"]');
    expect(errNotice?.textContent).toContain('Could not move this task');

    // Back focuses row by key
    (el.querySelector('.mr-this-work__back') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(el.querySelector('button[data-work="task:t-1"]'));

    // Reopen t-1 then remove t-1 underneath -> focuses remaining first row
    (el.querySelector('button[data-work="task:t-1"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();

    boardStore.apply(2, { tasks: [t2], ops: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(el.querySelector('button[data-work="task:t-2"]'));
  });

  it('offers "Turn into a task" only once on a decided decision and renders covering < Conversation with Needs you count (P-8)', async () => {
    const { fixture, boardStore, decisionsStore, attentionStore, sidePanel, calls } = await setup();
    const now = halfMinuteSig();

    const dec = makeDecision('dec-win', 'Ship release train?', 'closed');
    decisionsStore.apply(1, [dec]);
    attentionStore.apply(1, [
      { kind: 'message', id: 'm-attn-1', memberId: 'm-2', how: 'mention', at: now - 10_000 },
    ]);
    fixture.componentRef.setInput('covering', true);
    sidePanel.openWork({ kind: 'decision', key: 'dec-win' });

    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const backCov = el.querySelector('.mr-this-work__covering-back') as HTMLButtonElement;
    expect(backCov.textContent).toContain('Conversation (1 waiting)');

    const toTaskBtn = Array.from(el.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Turn into a task'
    ) as HTMLButtonElement;
    expect(toTaskBtn).toBeDefined();
    toTaskBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(calls.some(c => c.kind === 'changeTask')).toBe(true);
    const secondBtn = Array.from(el.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Turn into a task'
    );
    expect(secondBtn).toBeUndefined();

    // When the created task arrives on the board, "Became the task" links directly to it
    boardStore.apply(1, {
      tasks: [makeTask('t-made', decisionTaskTitle(dec.question, 'Option A', 120), 'todo', now)],
      ops: [],
    });
    fixture.detectChanges();
    expect(el.textContent).toContain('Became the task');
  });

  it('shows thread reply badges in WorkRow, embeds WorkThread in TaskDetail, sends with chosen surface, and opens MessageThreadDetail', async () => {
    const { fixture, boardStore, threadStore, timelineStore, sidePanel, calls } = await setup();
    const now = halfMinuteSig();
    const taskId = '11111111-1111-4111-8111-111111111111';
    const taskThreadId = formatTaskThreadId(taskId);
    const msgId = '22222222-2222-4222-8222-222222222222';
    const msgThreadId = formatMessageThreadId(msgId);

    const makeMsg = (id: string, text: string, surface?: 'thread' | 'needs-human' | 'outcome'): MessageRowView => ({
      kind: 'message',
      key: `msg:d-1:${id}`,
      id,
      memberId: 'm-2',
      deviceId: 'd-2',
      at: now - 5_000,
      authorName: 'Scout',
      authorKnown: true,
      authorRole: 'agent',
      authorAvatar: null,
      operatorId: 'm-1',
      operatorName: 'Ada',
      runtimeLabel: null,
      mine: false,
      ownDevice: false,
      continuation: false,
      forYou: false,
      retracted: false,
      isCanonical: true,
      equivocating: false,
      idCollision: false,
      inStackId: null,
      replyTo: null,
      text,
      blocks: parseMarkdown(text),
      segments: [],
      attachments: [],
      reactions: [],
      receipts: { show: false, delivered: 0, total: 0, isLocal: false },
      estimate: 48,
      ...(surface ? { surface } : {}),
    });

    boardStore.apply(1, { tasks: [makeTask(taskId, 'Ship threads', 'doing', now - 10_000, 'm-2')], ops: [] });
    threadStore.apply(1, {
      threads: {
        [taskThreadId]: [makeMsg('tm-1', 'Need your sign-off on API', 'needs-human')],
        [msgThreadId]: [makeMsg('tm-2', 'Draft ready', 'outcome')],
      },
      summaries: {
        [taskThreadId]: {
          threadId: taskThreadId,
          count: 1,
          participantIds: ['m-2'],
          lastAt: now - 5_000,
          needsHumanCount: 1,
          hasOutcome: false,
        },
        [msgThreadId]: {
          threadId: msgThreadId,
          count: 1,
          participantIds: ['m-2'],
          lastAt: now - 5_000,
          needsHumanCount: 0,
          hasOutcome: true,
        },
      },
    });
    timelineStore.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [makeMsg(msgId, 'Can we verify thread UI?')] }],
      window: { hasOlder: false, hasNewer: false, newerUnread: 0 },
    });

    sidePanel.openWork();
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const threadBadge = el.querySelector('.mr-work-row__thread.has-needs-human');
    expect(threadBadge?.textContent?.trim()).toBe('1');

    // Open TaskDetail -> embedded WorkThread shows message + allows sending with surface='outcome'
    (el.querySelector(`button[data-work="task:${taskId}"]`) as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('mr-work-thread')?.textContent).toContain('Need your sign-off on API');
    expect(el.querySelector('.mr-work-thread__badge.is-needs-human')?.textContent).toContain('Needs your input');

    const textarea = el.querySelector('mr-work-thread textarea') as HTMLTextAreaElement;
    textarea.value = 'Looks good, ship it!';
    textarea.dispatchEvent(new Event('input'));
    const outcomeBtn = Array.from(el.querySelectorAll('mr-work-thread mr-segmented-toggle button')).find(
      b => b.textContent?.trim() === 'Outcome'
    ) as HTMLButtonElement;
    outcomeBtn.click();
    fixture.detectChanges();

    (el.querySelector('.mr-work-thread__send') as HTMLButtonElement).click();
    await Promise.resolve();
    await fixture.whenStable();

    expect(calls).toContainEqual({
      kind: 'send',
      text: 'Looks good, ship it!',
      threadId: taskThreadId,
      surface: 'outcome',
    });

    // Open MessageThreadDetail for message ref
    sidePanel.openWork({ kind: 'message', key: msgId });
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('mr-message-thread-detail')?.textContent).toContain('Can we verify thread UI?');
    expect(el.querySelector('mr-message-thread-detail mr-work-thread')?.textContent).toContain('Draft ready');
    expect(el.querySelector('.mr-work-thread__badge.is-outcome')?.textContent).toContain('Outcome');
  });
});
