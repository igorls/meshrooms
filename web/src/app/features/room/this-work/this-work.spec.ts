import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { TaskBody } from '@domain/browser/board';
import { decisionTaskTitle, type Decision } from '@domain/browser/decisions';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { formatMessageThreadId, formatTaskThreadId } from '@domain/browser/work-threads';
import { parseMarkdown } from '@domain/markdown';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { MessageRowView, SessionCall } from '../../../data-plane/protocol.model';
import { Clock } from '../../../platform/clock';
import { Delays } from '../../../platform/delays';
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

describe('ThisWork, TaskDetail, DecisionDetail', () => {
  const halfMinuteSig = signal(Date.now());

  beforeEach(() => {
    halfMinuteSig.set(Date.now());
  });

  async function setup(options: { failChangeTask?: boolean; failVote?: boolean; createdRoom?: boolean } = {}) {
    const calls: SessionCall[] = [];
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Work Room', newcomers: 'since' as const }),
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
        if (options.failVote && call.kind === 'vote') return Promise.reject(new Error('No connection'));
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
        // The room service stores no role for the person who created the room.
        { id: 'm-1', name: 'Ada', ...(options.createdRoom ? {} : { role: 'human' as const }) },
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

  it('opens TaskDetail with h3 focus, shows P-5 inline error on failed move, and says so once the task is gone', async () => {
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
    sidePanel.openWork({ kind: 'task', key: 't-1' });
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;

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

    boardStore.apply(2, { tasks: [t2], ops: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('mr-task-detail')).toBeNull();
    expect(el.textContent).toContain('This is no longer in the room.');
  });

  it('offers "Turn into a task" only once on a decided decision', async () => {
    const { fixture, boardStore, decisionsStore, sidePanel, calls } = await setup();
    const now = halfMinuteSig();

    const dec = makeDecision('dec-win', 'Ship release train?', 'closed');
    decisionsStore.apply(1, [dec]);
    sidePanel.openWork({ kind: 'decision', key: 'dec-win' });

    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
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

  it('embeds WorkThread in TaskDetail, sends with chosen surface, and opens MessageThreadDetail', async () => {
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

    // TaskDetail's embedded WorkThread shows message + allows sending with surface='outcome'
    sidePanel.openWork({ kind: 'task', key: taskId });
    const el = fixture.nativeElement as HTMLElement;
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

    (el.querySelector('mr-work-thread .mr-composer-core__send') as HTMLButtonElement).click();
    await Promise.resolve();
    await fixture.whenStable();

    expect(calls).toContainEqual({
      kind: 'send',
      text: 'Looks good, ship it!',
      threadId: taskThreadId,
      surface: 'outcome',
      replyTo: 'tm-1',
    });

    // Open MessageThreadDetail for message ref
    sidePanel.openWork({ kind: 'message', key: msgId });
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('mr-message-thread-detail')?.textContent).toContain('Can we verify thread UI?');
    expect(el.querySelector('mr-message-thread-detail mr-work-thread')?.textContent).toContain('Draft ready');
    expect(el.querySelector('.mr-work-thread__badge.is-outcome')?.textContent).toContain('Outcome');
  });

  it('says how many votes are needed, when it is tied, and when it closes by the room’s rules', async () => {
    const { fixture, decisionsStore, sidePanel } = await setup();
    const label = async (change: Partial<Decision>) => {
      rev += 1;
      decisionsStore.apply(rev, [{ ...makeDecision('dec-1', 'Pick a day'), closesAt: null, ...change }]);
      fixture.detectChanges();
      await fixture.whenStable();
      return (fixture.nativeElement as HTMLElement).querySelector('.mr-decision-card__state')?.textContent?.trim();
    };
    let rev = 0;
    const tally = (voters: number, result: Decision['tally']['result']) => ({
      result, optionIds: [], tally: {}, voters, people: 5,
    });
    sidePanel.openWork({ kind: 'decision', key: 'dec-1' });
    const inTwoHours = halfMinuteSig() + 2 * 3_600_000;
    expect(await label({ tally: tally(1, 'decided') })).toBe('1 of 5 people voted');
    expect(await label({ tally: tally(1, 'decided'), votesNeeded: 2 })).toBe('1 of 2 votes needed');
    expect(await label({ tally: tally(2, 'draw'), votesNeeded: 2, roomClosesAt: inTwoHours }))
      .toBe('Tied, waiting for another vote · 2 h left');
    expect(await label({ tally: tally(1, 'decided'), votesNeeded: 1, settlesAt: halfMinuteSig() + 180_000, roomClosesAt: inTwoHours }))
      .toBe('1 of 5 people voted · 3 min left');
  });

  describe('after a vote', () => {
    const FIRST = 'Pick the launch day', SECOND = 'Pick the venue', THIRD = 'Pick the menu';

    async function openFirst(options: { failVote?: boolean; createdRoom?: boolean; keys?: number } = {}) {
      const room = await setup(options);
      const base = Date.now();
      const all = [FIRST, SECOND, THIRD].slice(0, options.keys ?? 3).map((question, i) => ({
        ...makeDecision(`dec-${String(i + 1)}`, question),
        closesAt: base + (i + 1) * 3_600_000,
      }));
      let rev = 0;
      const show = (list: readonly Decision[]) => {
        rev += 1;
        room.decisionsStore.apply(rev, list);
        room.attentionStore.apply(rev, list.map(decision => ({ kind: 'decision' as const, decision })));
      };
      show(all);

      let pending: (() => void) | null = null;
      vi.spyOn(TestBed.inject(Delays), 'after').mockImplementation((_ms, fn) => {
        pending = fn;
        return () => { pending = null; };
      });

      room.sidePanel.openWork({ kind: 'decision', key: 'dec-1' });
      const el = room.fixture.nativeElement as HTMLElement;
      const settle = async () => {
        room.fixture.detectChanges();
        await room.fixture.whenStable();
        room.fixture.detectChanges();
      };
      await settle();

      return {
        ...room, all, el, show, settle,
        question: () => el.querySelector('.mr-decision-card__question')?.textContent?.trim(),
        options: () => Array.from(el.querySelectorAll<HTMLButtonElement>('.mr-decision-card__vote')),
        waiting: () => pending !== null,
        pass: async () => {
          pending?.();
          await settle();
        },
      };
    }

    const voted = (decision: Decision, optionId = 'opt-a'): Decision => ({
      ...decision,
      votes: [{ op: `v-${decision.key}`, memberId: 'm-1', optionId, comment: '', at: Date.now(), counts: true }],
    });

    it('asks the person who created the room, and moves them on, like anyone else', async () => {
      const room = await openFirst({ createdRoom: true });
      expect(room.attentionStore.attention().decisions.map(d => d.question)).toEqual([FIRST, SECOND, THIRD]);

      room.options()[0].click();
      await room.settle();
      room.show([voted(room.all[0]), room.all[1], room.all[2]]);
      await room.pass();
      expect(room.question()).toBe(SECOND);
      expect(room.attentionStore.attention().decisions.map(d => d.question)).toEqual([SECOND, THIRD]);
    });

    it('opens the next decision that needs one, until none is left', async () => {
      const room = await openFirst();
      expect(room.question()).toBe(FIRST);

      room.options()[0].click();
      await room.settle();
      // The vote stays in view for a moment, and a second click can't reach the next decision's options.
      expect(room.question()).toBe(FIRST);
      expect(room.options().every(option => option.disabled)).toBe(true);
      room.show([voted(room.all[0]), room.all[1], room.all[2]]);
      await room.pass();
      expect(room.question()).toBe(SECOND);
      expect(document.activeElement?.textContent?.trim()).toBe(SECOND);
      expect(room.options().every(option => !option.disabled)).toBe(true);

      room.options()[1].click();
      await room.settle();
      room.show([voted(room.all[0]), voted(room.all[1]), room.all[2]]);
      await room.pass();
      expect(room.question()).toBe(THIRD);

      room.options()[0].click();
      await room.settle();
      expect(room.waiting()).toBe(false);
      room.show(room.all.map(decision => voted(decision)));
      await room.settle();
      expect(room.question()).toBe(THIRD);
      expect(room.options().every(option => !option.disabled)).toBe(true);
      expect(room.calls.filter(call => call.kind === 'vote').length).toBe(3);
    });

    it('stays when the vote is the only one waiting, fails, or changes an earlier vote', async () => {
      const only = await openFirst({ keys: 1 });
      only.options()[0].click();
      await only.settle();
      expect(only.waiting()).toBe(false);

      TestBed.resetTestingModule();
      const failing = await openFirst({ failVote: true });
      failing.options()[0].click();
      await failing.settle();
      expect(failing.waiting()).toBe(false);
      expect(failing.question()).toBe(FIRST);
      expect(failing.el.querySelector('.mr-decision-card__error')).not.toBeNull();

      TestBed.resetTestingModule();
      const changing = await openFirst();
      changing.show([voted(changing.all[0]), changing.all[1], changing.all[2]]);
      await changing.settle();
      changing.options()[1].click();
      await changing.settle();
      expect(changing.calls.some(call => call.kind === 'vote')).toBe(true);
      expect(changing.waiting()).toBe(false);
    });

    it('does not pull the person back when they go elsewhere first', async () => {
      const room = await openFirst();
      room.options()[0].click();
      await room.settle();
      expect(room.waiting()).toBe(true);
      room.sidePanel.openTasks();
      await room.settle();
      expect(room.waiting()).toBe(false);
      expect(room.sidePanel.kind()).toBe('tasks');
    });

    it('stays while a reply is written, and never carries a reason to the next decision', async () => {
      const room = await openFirst();
      const reply = room.el.querySelector('mr-work-thread textarea') as HTMLTextAreaElement;
      reply.value = 'Can we wait a day?';
      reply.dispatchEvent(new Event('input'));
      room.options()[0].click();
      await room.settle();
      expect(room.waiting()).toBe(false);
      expect(room.question()).toBe(FIRST);

      TestBed.resetTestingModule();
      const reasoned = await openFirst();
      const addReason = Array.from(reasoned.el.querySelectorAll('button')).find(
        b => b.textContent?.trim() === 'Add a reason'
      ) as HTMLButtonElement;
      addReason.click();
      await reasoned.settle();
      const reason = reasoned.el.querySelector('#work-decision-dec-1-comment') as HTMLInputElement;
      reason.value = 'Everyone is free';
      reason.dispatchEvent(new Event('input'));
      reasoned.options()[0].click();
      await reasoned.settle();
      await reasoned.pass();
      expect(reasoned.question()).toBe(SECOND);
      reasoned.options()[0].click();
      await reasoned.settle();
      const comments = reasoned.calls.flatMap(call => (call.kind === 'vote' ? [call.comment] : []));
      expect(comments).toEqual(['Everyone is free', undefined]);
    });
  });
});
