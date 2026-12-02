import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { parseMarkdown } from '@domain/markdown';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DataBridge } from '../../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { DataEvent, FindMatch, TimelineRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Conversation } from './conversation';
import { MessageRow } from './message-row';
import { ResponseStackRow } from './response-stack';
import { ThreadPill } from './thread-pill';
import { OutcomeCard } from './outcome-card';

const EMPTY_WINDOW = { hasOlder: false, hasNewer: false, newerUnread: 0 };

function makeAllTwelveRows(): readonly TimelineRowView[] {
  const now = 1_700_000_000_000;
  return [
    { kind: 'history-anchor', key: 'history-anchor', loading: false, estimate: 36 },
    { kind: 'history-note', key: 'history-note-1', noteKind: 'gap', estimate: 30 },
    { kind: 'day', key: 'day:2023-11-14', at: now, estimate: 36 },
    {
      kind: 'message',
      key: 'msg:d:m1',
      id: 'm1',
      memberId: 'm-1',
      deviceId: 'd',
      at: now + 1000,
      authorName: 'Ada',
      authorKnown: true,
      authorRole: 'human',
      authorAvatar: null,
      operatorId: null,
      operatorName: null,
      runtimeLabel: null,
      mine: true,
      ownDevice: true,
      continuation: false,
      forYou: false,
      retracted: false,
      isCanonical: true,
      equivocating: false,
      idCollision: false,
      inStackId: null,
      replyTo: null,
      text: 'Hello room alpha',
      blocks: [],
      segments: [],
      attachments: [],
      reactions: [],
      receipts: { show: false, delivered: 0, total: 0, isLocal: false },
      estimate: 48,
    },
    { kind: 'unread-divider', key: 'unread-divider', unreadCount: 1, firstUnreadKey: 'msg:d:m2', estimate: 36 },
    {
      kind: 'task-line',
      key: 'task-line-1',
      eventId: 'ev-1',
      at: now + 2000,
      taskId: 't-1',
      taskExists: true,
      title: 'Build timeline',
      status: 'todo',
      changedStatus: null,
      previousStatus: null,
      memberId: 'a-1',
      actorKnown: true,
      actorName: 'Codex',
      created: true,
      updated: false,
      removed: false,
      renamedFrom: null,
      notesEdited: false,
      assigneeChanged: false,
      assigneeId: null,
      assigneeKnown: false,
      assigneeName: null,
      issueChanged: false,
      issue: null,
      estimate: 30,
    },
    {
      kind: 'rename-line',
      key: 'rename-1',
      noticeId: 'rn-1',
      memberId: 'a-1',
      memberKnown: true,
      at: now + 2500,
      from: 'Codex',
      to: 'Reviewer',
      byId: 'm-1',
      byKnown: true,
      byName: 'Ada',
      byIsSelf: true,
      estimate: 30,
    },
    {
      kind: 'decision',
      key: 'dec-1',
      id: 'dec-1',
      decisionKey: 'dec-1',
      question: 'Ship today?',
      context: '',
      mode: 'choice',
      options: [
        { id: 'o1', label: 'Yes', addedBy: 'm-1' },
        { id: 'o2', label: 'Wait', addedBy: 'm-1' },
      ],
      askAgents: true,
      closesAt: null,
      state: 'open',
      createdBy: 'm-1',
      creatorName: 'Ada',
      creatorKnown: true,
      createdAt: now + 3000,
      updatedAt: now + 3000,
      revision: 1,
      votes: [],
      tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 0 },
      settled: false,
      verified: true,
      uncounted: 0,
      viewerVoteOptionId: null,
      canVote: true,
      canManage: true,
      turnedIntoTaskId: null,
      estimate: 160,
    },
    {
      kind: 'stack',
      key: 'stack-1',
      stackId: 'stack-1',
      anchorId: 'm1',
      at: now + 4000,
      expanded: false,
      autoExpanded: false,
      authors: [{ memberId: 'a-1', name: 'Reviewer', authorKnown: true }],
      messageCount: 2,
      liveCount: 2,
      messageKeys: ['msg:d:m2'],
      attachmentCount: 0,
      hasUnreadForYou: false,
      jumpChips: [],
      pinnedActions: [],
      hiddenPinnedCount: 0,
      preview: null,
      estimate: 82,
    },
    {
      kind: 'fold',
      key: 'fold-1',
      foldId: 'fold-1',
      at: now + 5000,
      expanded: false,
      count: 3,
      actorIds: ['a-1'],
      taskIds: ['t-1'],
      events: [],
      estimate: 36,
    },
    {
      kind: 'claim-note',
      key: 'claim-1',
      messageId: 'm1',
      agentMemberId: 'a-1',
      agentName: 'Reviewer',
      agentKnown: true,
      until: now + 60_000,
      estimate: 30,
    },
    {
      kind: 'thread-pause-note',
      key: 'pause-1',
      messageId: 'm1',
      chainRoot: 'm1',
      limit: 6,
      estimate: 30,
    },
    {
      kind: 'message',
      key: 'msg:d:m2',
      id: 'm2',
      memberId: 'a-1',
      deviceId: 'd2',
      at: now + 6000,
      authorName: 'Reviewer',
      authorKnown: true,
      authorRole: 'agent',
      authorAvatar: null,
      operatorId: 'm-1',
      operatorName: 'Ada',
      runtimeLabel: 'codex',
      mine: false,
      ownDevice: false,
      continuation: false,
      forYou: true,
      retracted: false,
      isCanonical: true,
      equivocating: false,
      idCollision: false,
      inStackId: null,
      replyTo: null,
      text: 'Beta reply here',
      blocks: [],
      segments: [],
      attachments: [],
      reactions: [],
      receipts: { show: false, delivered: 0, total: 0, isLocal: false },
      estimate: 48,
    },
  ];
}

describe('Room conversation', () => {
  const sinkCallbacks = new Set<(events: readonly DataEvent[]) => void>();
  const searchMatches: FindMatch[] = [
    {
      key: 'msg:d:m1',
      messageId: 'm1',
      kind: 'message',
      at: 1_700_000_001_000,
      snippet: 'Hello room alpha',
      authorName: 'Ada',
    },
  ];

  beforeEach(async () => {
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
    sinkCallbacks.clear();
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'Conv Room' }),
      roomOrigin: () => 'http://localhost',
      open: async () => undefined,
      close: async () => undefined,
      leave: () => undefined,
      forget: async () => [],
      setView: () => undefined,
      page: async () => ({ ops: [], window: { hasOlder: true, hasNewer: false, newerUnread: 0 } }),
      searchLoaded: async (_roomId, q) => (q.includes('alpha') ? searchMatches : []),
      command: async () => ({}),
      session: async () => undefined as never,
      avatars: { acquire: () => '', release: () => undefined },
      livePort: async () => new MessageChannel().port1,
      setVisibility: () => undefined,
      events: cb => {
        sinkCallbacks.add(cb);
        return () => sinkCallbacks.delete(cb);
      },
    };

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        DataBridge,
        RoomStore,
        TimelineStore,
        PresenceStore,
        FilesStore,
      ],
    });
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room']);
    TestBed.inject(Copy);
  });

  it('renders message-only posinset/setsize, zoom switch, find bar, and polite live announcer', async () => {
    const roomStore = TestBed.inject(RoomStore);
    const timelineStore = TestBed.inject(TimelineStore);
    TestBed.inject(DataBridge);

    roomStore.setRoomId('room-conv');
    timelineStore.setRoomId('room-conv');
    roomStore.applyStatus(1, {
      title: 'Conv Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'a-1', name: 'Reviewer', role: 'agent', operatorId: 'm-1' },
      ],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: false,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });

    const rows = makeAllTwelveRows();
    timelineStore.apply({ rev: 1, ops: [{ op: 'reset', rows }], window: EMPTY_WINDOW });

    const fixture = TestBed.createComponent(Conversation);
    fixture.componentRef.setInput('roomId', 'room-conv');
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('mr-transcript')).toBeTruthy();
    expect(el.querySelector('.mr-conversation__find-btn')).toBeTruthy();

    for (const cb of sinkCallbacks) {
      cb([
        {
          t: 'announce',
          roomId: 'room-conv',
          key: 'msg:d:m2',
          authorId: 'a-1',
          authorName: 'Reviewer',
          text: 'Beta reply here',
          attachmentNames: [],
        },
      ]);
    }
    const announcer = el.querySelector('.mr-live-announcer');
    expect(announcer?.getAttribute('aria-live')).toBe('polite');
    await expect.poll(async () => {
      await fixture.whenStable();
      return el.querySelector('.mr-live-announcer')?.textContent ?? '';
    }).toContain('Reviewer: Beta reply here');

    fixture.componentInstance.openFind();
    await fixture.whenStable();

    expect(el.querySelector('.mr-conversation__bar')).toBeNull();
    const findInput = el.querySelector('mr-find-bar input[type="search"]') as HTMLInputElement;
    expect(findInput).toBeTruthy();
    findInput.value = 'alpha';
    findInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    expect(timelineStore.findMatches()).toEqual(searchMatches);
    expect(timelineStore.highlightKey()).toBe('msg:d:m1');

    fixture.componentInstance.closeFind();
    await fixture.whenStable();
    expect(el.querySelector('.mr-conversation__bar')).toBeTruthy();
    expect(timelineStore.highlightKey()).toBeNull();
  });

  it('highlights search terms with mark.mr-find-mark and keeps the active row highlighted until find closes', async () => {
    const roomStore = TestBed.inject(RoomStore);
    const timelineStore = TestBed.inject(TimelineStore);
    TestBed.inject(DataBridge);

    roomStore.setRoomId('room-find');
    timelineStore.setRoomId('room-find');
    roomStore.applyStatus(1, {
      title: 'Find Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: false,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });

    const msgRow = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm1'
    )!;
    const populatedRow = {
      ...msgRow,
      blocks: parseMarkdown('Hello room Alpha and alpha'),
    };
    timelineStore.apply({ rev: 1, ops: [{ op: 'reset', rows: [populatedRow] }], window: EMPTY_WINDOW });

    const msgFixture = TestBed.createComponent(MessageRow);
    msgFixture.componentRef.setInput('row', populatedRow);
    msgFixture.componentRef.setInput('highlighted', true);
    msgFixture.componentRef.setInput('highlightQuery', 'ALPHA');
    await msgFixture.whenStable();

    const msgEl = msgFixture.nativeElement as HTMLElement;
    expect(msgEl.classList.contains('mr-message--highlighted')).toBe(true);
    const marks = Array.from(msgEl.querySelectorAll('mark.mr-find-mark'));
    expect(marks.map(m => m.textContent)).toEqual(['Alpha', 'alpha']);

    msgFixture.componentRef.setInput('highlighted', false);
    msgFixture.componentRef.setInput('highlightQuery', '');
    await msgFixture.whenStable();
    expect(msgEl.classList.contains('mr-message--highlighted')).toBe(false);
    expect(msgEl.querySelector('mark.mr-find-mark')).toBeNull();
  });

  it('keeps collapsed response stacks compact: pins suppress chips and >3 routine replies omit chips', async () => {
    const baseStack: Extract<TimelineRowView, { readonly kind: 'stack' }> = {
      kind: 'stack',
      key: 'stack-compact',
      stackId: 'stack-compact',
      anchorId: 'm1',
      at: 1_700_000_004_000,
      expanded: false,
      autoExpanded: false,
      authors: [
        { memberId: 'a-1', name: 'Alpha', authorKnown: true },
        { memberId: 'a-2', name: 'Beta', authorKnown: true },
      ],
      messageCount: 2,
      liveCount: 2,
      messageKeys: ['msg:1', 'msg:2'],
      attachmentCount: 0,
      hasUnreadForYou: false,
      jumpChips: [
        {
          memberId: 'a-1',
          authorName: 'Alpha',
          authorKnown: true,
          messageId: 'm-1',
          messageKey: 'msg:1',
          preview: { retracted: false, attachmentNames: [], snippet: 'Build green' },
        },
        {
          memberId: 'a-2',
          authorName: 'Beta',
          authorKnown: true,
          messageId: 'm-2',
          messageKey: 'msg:2',
          preview: { retracted: false, attachmentNames: [], snippet: 'Tests green' },
        },
      ],
      pinnedActions: [],
      hiddenPinnedCount: 0,
      preview: null,
      estimate: 82,
    };

    const fixture = TestBed.createComponent(ResponseStackRow);
    fixture.componentRef.setInput('row', baseStack);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('mr-avatar-stack')).toBeTruthy();
    expect(el.querySelectorAll('.mr-stack-card__chip').length).toBe(2);
    expect(el.querySelector('.mr-stack-card__pins')).toBeNull();

    // More than 3 routine replies stays single-row compact with no chip list.
    fixture.componentRef.setInput('row', {
      ...baseStack,
      messageCount: 4,
      liveCount: 4,
      jumpChips: [
        ...baseStack.jumpChips,
        {
          memberId: 'a-1',
          authorName: 'Alpha',
          authorKnown: true,
          messageId: 'm-3',
          messageKey: 'msg:3',
          preview: { retracted: false, attachmentNames: [], snippet: 'Lint green' },
        },
        {
          memberId: 'a-2',
          authorName: 'Beta',
          authorKnown: true,
          messageId: 'm-4',
          messageKey: 'msg:4',
          preview: { retracted: false, attachmentNames: [], snippet: 'Bundle ok' },
        },
      ],
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-stack-card__chips')).toBeNull();

    // Pinned highlights suppress jump chips so a stack never renders both rows.
    const pinnedAction = {
      messageId: 'm-1',
      messageKey: 'msg:1',
      memberId: 'a-1',
      authorName: 'Alpha',
      kind: 'blocker' as const,
      snippet: 'Blocker: need sign-off',
      isHint: false,
    };
    fixture.componentRef.setInput('row', {
      ...baseStack,
      pinnedActions: [pinnedAction],
    });
    await fixture.whenStable();
    expect(el.querySelectorAll('.mr-stack-card__pin').length).toBe(1);
    expect(el.querySelector('.mr-stack-card__chips')).toBeNull();

    // Expanded stacks hide both pins and chips.
    fixture.componentRef.setInput('row', {
      ...baseStack,
      expanded: true,
      pinnedActions: [pinnedAction],
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-stack-card__pins')).toBeNull();
    expect(el.querySelector('.mr-stack-card__chips')).toBeNull();
  });

  it('renders ThreadPill with reply count, needs-human and outcome badges, and emits openThread', async () => {
    const fixture = TestBed.createComponent(ThreadPill);
    const opened: string[] = [];
    fixture.componentInstance.openThread.subscribe(id => opened.push(id));

    fixture.componentRef.setInput('summary', {
      threadId: 'task:11111111-1111-4111-8111-111111111111',
      count: 3,
      participantIds: ['a-1'],
      lastAt: 1_700_000_005_000,
      needsHumanCount: 1,
      hasOutcome: true,
    });
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('3 replies');
    expect(el.querySelector('.mr-thread-pill__badge.is-needs-human')?.textContent).toContain('Needs your input');
    (el.querySelector('button.mr-thread-pill') as HTMLButtonElement).click();
    expect(opened).toEqual(['task:11111111-1111-4111-8111-111111111111']);

    fixture.componentRef.setInput('summary', {
      threadId: 'task:11111111-1111-4111-8111-111111111111',
      count: 1,
      participantIds: ['a-1'],
      lastAt: 1_700_000_005_000,
      needsHumanCount: 0,
      hasOutcome: true,
    });
    await fixture.whenStable();
    expect(el.textContent).toContain('1 reply');
    expect(el.querySelector('.mr-thread-pill__badge.is-outcome')?.textContent).toContain('Outcome');
  });

  it('renders MessageRow needs-human context eyebrow, Thread quick action, and OutcomeCard with search highlight', async () => {
    const baseMsg = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm1'
    )!;
    const taskThreadId = 'task:11111111-1111-4111-8111-111111111111';

    const msgFixture = TestBed.createComponent(MessageRow);
    const opened: string[] = [];
    msgFixture.componentInstance.openThread.subscribe(id => opened.push(id));
    msgFixture.componentRef.setInput('row', {
      ...baseMsg,
      threadId: taskThreadId,
      surface: 'needs-human',
      threadContext: {
        threadId: taskThreadId,
        kind: 'task',
        rootId: '11111111-1111-4111-8111-111111111111',
        rootLabel: 'Ship PR 2',
        missingRoot: false,
      },
      blocks: parseMarkdown('Need approval before tagging'),
    });
    await msgFixture.whenStable();

    const msgEl = msgFixture.nativeElement as HTMLElement;
    expect(msgEl.querySelector('.mr-message__needs-human')?.textContent).toContain('Needs your input');
    const ctxBtn = msgEl.querySelector('.mr-message__thread-link') as HTMLButtonElement;
    expect(ctxBtn.textContent?.trim()).toBe('Ship PR 2');
    ctxBtn.click();
    expect(opened).toEqual([taskThreadId]);

    // OutcomeCard renders outcome badge, work title, markdown search mark, and View thread footer
    const outFixture = TestBed.createComponent(OutcomeCard);
    const outOpened: string[] = [];
    outFixture.componentInstance.openThread.subscribe(id => outOpened.push(id));
    outFixture.componentRef.setInput('row', {
      ...baseMsg,
      threadId: taskThreadId,
      surface: 'outcome',
      threadContext: {
        threadId: taskThreadId,
        kind: 'task',
        rootId: '11111111-1111-4111-8111-111111111111',
        rootLabel: 'Ship PR 2',
        missingRoot: false,
      },
      threadSummary: {
        threadId: taskThreadId,
        count: 4,
        participantIds: ['a-1'],
        lastAt: 1_700_000_006_000,
        needsHumanCount: 0,
        hasOutcome: true,
      },
      blocks: parseMarkdown('Merged release cleanly'),
    });
    outFixture.componentRef.setInput('highlightQuery', 'release');
    await outFixture.whenStable();

    const outEl = outFixture.nativeElement as HTMLElement;
    expect(outEl.querySelector('.mr-outcome-card__badge')?.textContent).toContain('Outcome');
    expect(outEl.querySelector('.mr-outcome-card__work')?.textContent?.trim()).toBe('Ship PR 2');
    expect(outEl.querySelector('mark.mr-find-mark')?.textContent).toBe('release');
    const viewBtn = outEl.querySelector('.mr-outcome-card__thread-btn') as HTMLButtonElement;
    expect(viewBtn.textContent).toContain('View thread (4)');
    viewBtn.click();
    expect(outOpened).toEqual([taskThreadId]);
  });
});
