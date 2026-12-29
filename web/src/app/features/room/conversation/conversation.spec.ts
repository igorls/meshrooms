import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { WORKING_STALE_MS } from '@domain/browser/activity';
import type { Task } from '@domain/collab';
import { parseMarkdown } from '@domain/markdown';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DataBridge } from '../../../data-plane/data-bridge';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { DataEvent, FindMatch, TimelineRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { FilesStore } from '../../../state/room/files-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Conversation } from './conversation';
import { DecisionRow, type DecisionRowData } from './decision-row';
import { MessageRow } from './message-row';
import { ResponseStackRow } from './response-stack';
import { ThreadPill } from './thread-pill';
import { OutcomeCard } from './outcome-card';
import { HistoryNoteRow } from './history-note';
import { RenameLineRow } from './rename-line';
import { RoomRenameLine } from './room-rename-line';
import { tooltipOf } from '../../../ui/tooltip/tooltip.harness';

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
        BoardStore,
        DecisionsStore,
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

    // Find is a popover from the Find button, which stays and says it is open; without the popover API (jsdom) it
    // opens in the overlay container, outside the conversation.
    expect(el.querySelector('.mr-conversation__find-btn')?.getAttribute('aria-expanded')).toBe('true');
    await expect.poll(async () => {
      await fixture.whenStable();
      return document.querySelector('mr-find-bar input[type="search"]');
    }).toBeTruthy();
    const findInput = document.querySelector('mr-find-bar input[type="search"]') as HTMLInputElement;
    findInput.value = 'alpha';
    findInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    expect(timelineStore.findMatches()).toEqual(searchMatches);
    expect(timelineStore.highlightKey()).toBe('msg:d:m1');

    fixture.componentInstance.closeFind();
    await fixture.whenStable();
    expect(el.querySelector('.mr-conversation__find-btn')?.getAttribute('aria-expanded')).toBe('false');
    expect(timelineStore.highlightKey()).toBeNull();
  });

  it('shows a working indicator only for fresh activity tied to an unanswered visible message', async () => {
    const roomStore = TestBed.inject(RoomStore);
    const timelineStore = TestBed.inject(TimelineStore);
    const presenceStore = TestBed.inject(PresenceStore);
    TestBed.inject(DataBridge);

    const now = Date.now();
    roomStore.setRoomId('room-working');
    timelineStore.setRoomId('room-working');
    roomStore.applyStatus(1, {
      title: 'Working Room',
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
      devices: [{ id: 'd-agent', publicKey: 'key', label: 'Reviewer', memberId: 'a-1', admittedAt: now }],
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

    const humanRow = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm1'
    )!;
    const requestA = { ...humanRow, key: 'msg:d:request-a', id: 'request-a', at: now, text: 'Request A' };
    const requestB = { ...humanRow, key: 'msg:d:request-b', id: 'request-b', at: now + 1, text: 'Request B' };
    timelineStore.apply({
      rev: 1,
      ops: [{ op: 'reset', rows: [requestA, requestB] }],
      window: EMPTY_WINDOW,
    });
    presenceStore.apply(1, {
      activity: {
        'd-agent': {
          state: 'working',
          since: now,
          heartbeat: now,
          receivedAt: now,
          on: { messages: ['request-a'] },
        },
      },
      connected: ['d-agent'],
    });

    const fixture = TestBed.createComponent(Conversation);
    fixture.componentRef.setInput('roomId', 'room-working');
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;

    expect(el.querySelector('.mr-transcript__working')?.textContent).toContain('Reviewer is replying');

    presenceStore.apply(2, {
      activity: {
        'd-agent': {
          state: 'working',
          since: now,
          heartbeat: now - WORKING_STALE_MS - 1,
          receivedAt: now,
          on: { messages: ['request-a'] },
        },
      },
      connected: ['d-agent'],
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeNull();

    presenceStore.apply(3, {
      activity: {
        'd-agent': {
          state: 'working',
          since: now,
          heartbeat: now,
          receivedAt: now,
          on: { messages: ['unrelated-message'] },
        },
      },
      connected: ['d-agent'],
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeNull();

    presenceStore.apply(4, {
      activity: {
        'd-agent': {
          state: 'working',
          since: now,
          heartbeat: now,
          receivedAt: now,
          on: { messages: ['request-a'] },
        },
      },
      connected: ['d-agent'],
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeTruthy();

    timelineStore.apply({
      rev: 2,
      ops: [{ op: 'reset', rows: [{ ...requestA, retracted: true }, requestB] }],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeNull();

    timelineStore.apply({
      rev: 3,
      ops: [{ op: 'reset', rows: [requestA, requestB] }],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeTruthy();

    const agentReply = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm2'
    )!;
    const replyTo = (id: string, text: string) => ({
      id,
      key: `msg:d:${id}`,
      authorMemberId: 'm-1',
      authorName: 'Ada',
      authorKnown: true,
      text,
      attachmentNames: [],
      retracted: false,
      resolved: true,
    });
    const replyToB = {
      ...agentReply,
      key: 'msg:d:reply-to-b',
      id: 'reply-to-b',
      at: now + 2,
      replyTo: replyTo('request-b', 'Request B'),
    };
    timelineStore.apply({
      rev: 4,
      ops: [{ op: 'reset', rows: [requestA, requestB, replyToB] }],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeTruthy();

    const replyStack = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'stack' }> => r.kind === 'stack' && r.key === 'stack-1'
    )!;
    timelineStore.apply({
      rev: 5,
      ops: [{ op: 'reset', rows: [requestA, requestB, { ...replyStack, anchorId: 'request-b', at: now + 2 }] }],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeTruthy();

    timelineStore.apply({
      rev: 6,
      ops: [
        {
          op: 'reset',
          rows: [
            requestA,
            requestB,
            { ...replyToB, key: 'msg:d:reply-to-a', id: 'reply-to-a', replyTo: replyTo('request-a', 'Request A') },
          ],
        },
      ],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeNull();

    timelineStore.apply({
      rev: 7,
      ops: [{ op: 'reset', rows: [requestA, requestB, { ...replyStack, anchorId: 'request-a', at: now + 2 }] }],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(el.querySelector('.mr-transcript__working')).toBeNull();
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

  it('shows the harness an agent reported as a visible chip marked as unverified', async () => {
    const agentRow = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm2'
    )!;
    const fixture = TestBed.createComponent(MessageRow);
    fixture.componentRef.setInput('row', { ...agentRow, harnessLabel: 'Codex CLI', runtimeLabel: 'Codex CLI \u00b7 gpt-5.1-codex' });
    await fixture.whenStable();
    const chip = (fixture.nativeElement as HTMLElement).querySelector('.mr-message__harness');
    expect(chip?.textContent?.trim()).toBe('Codex CLI');
    expect(tooltipOf(chip)).toBe('Codex CLI \u00b7 gpt-5.1-codex (reported by the agent)');

    fixture.componentRef.setInput('row', { ...agentRow, harnessLabel: null });
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).querySelector('.mr-message__harness')).toBeNull();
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

  it('renders clickable task chips for task:<shortId|uuid> outside code spans and emits openTask on click', async () => {
    const baseMsg = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm1'
    )!;
    const baseTask = {
      notes: '',
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
      revision: 1,
    };
    const taskA: Task = {
      ...baseTask,
      id: '4e73cb6e-1111-4111-8111-111111111111',
      title: 'Wire composer task mentions',
      status: 'doing',
    };
    const taskB: Task = {
      ...baseTask,
      id: '99aa11bb-2222-4222-8222-222222222222',
      title: 'Review chip accessibility',
      status: 'review',
    };

    const msgFixture = TestBed.createComponent(MessageRow);
    const openedTasks: string[] = [];
    msgFixture.componentInstance.openTask.subscribe(id => openedTasks.push(id));
    msgFixture.componentRef.setInput('tasks', [taskA, taskB]);
    msgFixture.componentRef.setInput('row', {
      ...baseMsg,
      blocks: parseMarkdown(
        'Check task:4e73cb6e and task:99aa11bb-2222-4222-8222-222222222222, ignore `task:4e73cb6e`, [task:4e73cb6e](https://example.com), and task:deadbeef.\n\n```\ntask:4e73cb6e\n```'
      ),
    });
    await msgFixture.whenStable();

    const el = msgFixture.nativeElement as HTMLElement;
    const chips = Array.from(el.querySelectorAll('button.md-task-ref')) as HTMLButtonElement[];
    expect(chips.length).toBe(2);
    expect(el.querySelector('a button.md-task-ref')).toBeNull();

    expect(chips[0].getAttribute('data-stage')).toBe('doing');
    expect(tooltipOf(chips[0])).toBe('Wire composer task mentions');
    expect(chips[0].textContent).toContain('Wire composer task mentions');
    expect(chips[0].textContent).toContain('In progress');

    expect(chips[1].getAttribute('data-stage')).toBe('review');
    expect(chips[1].textContent).toContain('Review chip accessibility');
    expect(chips[1].textContent).toContain('In review');

    // Inline code and fenced code remain literal code, unmatched token remains plain text.
    expect(el.querySelector('p code')?.textContent).toBe('task:4e73cb6e');
    expect(el.querySelector('figure.md-code pre code')?.textContent).toBe('task:4e73cb6e');
    expect(el.textContent).toContain('task:deadbeef');

    // Clicking chips opens the full task UUID.
    chips[0].click();
    chips[1].click();
    expect(openedTasks).toEqual([taskA.id, taskB.id]);

    // Updating the task live updates the chip title and stage.
    msgFixture.componentRef.setInput('tasks', [
      { ...taskA, title: 'Shipped composer task mentions', status: 'done' },
      taskB,
    ]);
    await msgFixture.whenStable();
    const updatedChip = el.querySelector('button.md-task-ref') as HTMLButtonElement;
    expect(updatedChip.getAttribute('data-stage')).toBe('done');
    expect(updatedChip.textContent).toContain('Shipped composer task mentions');
    expect(updatedChip.textContent).toContain('Done');

    // OutcomeCard also renders clickable task chips and emits openTask.
    const outFixture = TestBed.createComponent(OutcomeCard);
    const outTasks: string[] = [];
    outFixture.componentInstance.openTask.subscribe(id => outTasks.push(id));
    outFixture.componentRef.setInput('tasks', [taskA]);
    outFixture.componentRef.setInput('row', {
      ...baseMsg,
      surface: 'outcome',
      blocks: parseMarkdown('Finished task:4e73cb6e cleanly'),
    });
    await outFixture.whenStable();
    const outChip = outFixture.nativeElement.querySelector('button.md-task-ref') as HTMLButtonElement;
    expect(outChip).toBeTruthy();
    outChip.click();
    expect(outTasks).toEqual([taskA.id]);
  });

  it('renders RenameLineRow distinctly for person self-renames and agent renames', async () => {
    const fixture = TestBed.createComponent(RenameLineRow);
    const now = 1_700_000_000_000;

    fixture.componentRef.setInput('row', {
      kind: 'rename-line',
      key: 'rename:self-other',
      noticeId: 'rn-self-other',
      memberId: 'm-2',
      memberKnown: true,
      byId: 'm-2',
      byKnown: true,
      byName: 'Ana',
      byIsSelf: false,
      from: 'Morel',
      to: 'Ana',
      at: now,
      estimate: 32,
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('Morel is now Ana');

    fixture.componentRef.setInput('row', {
      kind: 'rename-line',
      key: 'rename:self-you',
      noticeId: 'rn-self-you',
      memberId: 'm-1',
      memberKnown: true,
      byId: 'm-1',
      byKnown: true,
      byName: 'Ana',
      byIsSelf: true,
      from: 'Morel',
      to: 'Ana',
      at: now,
      estimate: 32,
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('You changed your name from Morel to Ana');

    fixture.componentRef.setInput('row', {
      kind: 'rename-line',
      key: 'rename:agent',
      noticeId: 'rn-agent',
      memberId: 'a-1',
      memberKnown: true,
      byId: 'm-1',
      byKnown: true,
      byName: 'Ada',
      byIsSelf: true,
      from: 'Codex',
      to: 'Reviewer',
      at: now,
      estimate: 32,
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('You renamed Codex to Reviewer');
  });

  it('says with whom earlier messages were shared, to everyone, and where the viewer’s own stand', async () => {
    const line = TestBed.createComponent(RoomRenameLine);
    const row = { kind: 'history-line' as const, key: 'rename:h', history: 'shared' as const, sharedName: 'Bia', sharedIsSelf: false, at: 1_700_000_000_000, estimate: 40 };
    const said = async (change: object) => {
      line.componentRef.setInput('row', { ...row, ...change });
      await line.whenStable();
      return (line.nativeElement as HTMLElement).querySelector('.mr-room-rename-line__text')?.textContent?.trim();
    };
    expect(await said({})).toBe('Earlier messages were shared with Bia');
    expect(await said({ sharedIsSelf: true })).toBe('Earlier messages were shared with you');
    expect(await said({ sharedName: null })).toBe('Earlier messages were shared with a former member');
    expect(await said({ history: 'opened', sharedName: null })).toBe('New people can now see earlier messages when the host admits them');

    const note = TestBed.createComponent(HistoryNoteRow);
    for (const [noteKind, text] of [
      ['unshared', 'wasn’t shared with you'],
      ['getting', 'Getting earlier messages…'],
      ['waiting', 'when someone who has them is online'],
    ] as const) {
      note.componentRef.setInput('row', { kind: 'history-note', key: 'history-note:earlier', noteKind, estimate: 36 });
      await note.whenStable();
      const el = (note.nativeElement as HTMLElement).querySelector('p')!;
      expect(el.textContent).toContain(text);
      expect([el.getAttribute('role'), el.classList.contains('is-alert')]).toEqual(['status', false]);
    }
  });

  it('says who made whom the host, to each of them and to everyone else', async () => {
    const line = TestBed.createComponent(RoomRenameLine);
    const row = { kind: 'host-line' as const, key: 'rename:host:3', hostName: 'Bia', hostIsSelf: false, by: { name: 'Ada', isSelf: false }, at: 1_700_000_000_000, estimate: 40 };
    const said = async (change: object) => {
      line.componentRef.setInput('row', { ...row, ...change });
      await line.whenStable();
      return (line.nativeElement as HTMLElement).querySelector('.mr-room-rename-line__text')?.textContent?.trim();
    };
    expect(await said({})).toBe('Ada made Bia the host');
    expect(await said({ hostIsSelf: true })).toBe('Ada made you the host');
    expect(await said({ by: { name: 'Ada', isSelf: true } })).toBe('You made Bia the host');
    expect(await said({ by: { name: null, isSelf: false } })).toBe('Former member made Bia the host');
    expect(await said({ hostName: null })).toBe('Ada made a former member the host');
    // Who handed it over is not known to this device.
    expect(await said({ by: null })).toBe('Bia is now the host');
    expect(await said({ by: null, hostIsSelf: true })).toBe('You’re now the host');
    expect(await said({ by: null, hostName: null })).toBe('Former member is now the host');
  });

  it('renders a room rename as a divider naming who renamed it, from what to what', async () => {
    const fixture = TestBed.createComponent(RoomRenameLine);
    const row = {
      kind: 'room-rename-line' as const,
      key: 'rename:room-1',
      noticeId: 'room-1',
      byId: 'm-1',
      byName: 'Ada',
      byKnown: true,
      byIsSelf: false,
      from: 'Kickoff',
      to: 'Launch week',
      at: 1_700_000_000_000,
      estimate: 40,
    };
    fixture.componentRef.setInput('row', row);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Ada renamed the room from Kickoff to Launch week');
    expect(el.querySelectorAll('.mr-room-rename-line__line')).toHaveLength(2);

    fixture.componentRef.setInput('row', { ...row, byIsSelf: true });
    await fixture.whenStable();
    expect(el.textContent).toContain('You renamed the room from Kickoff to Launch week');

    fixture.componentRef.setInput('row', { ...row, byKnown: false, byName: null });
    await fixture.whenStable();
    expect(el.textContent).toContain('Former member renamed the room from Kickoff to Launch week');
  });

  it('DecisionRow supports multi-select checkbox voting and clearing', async () => {
    const calls: unknown[] = [];
    const plane = TestBed.inject(DATA_PLANE) as { session: (roomId: string, call: unknown) => Promise<unknown> };
    plane.session = async (_roomId, call) => {
      calls.push(call);
      return undefined;
    };
    const roomStore = TestBed.inject(RoomStore);
    roomStore.setRoomId('room-multi');
    TestBed.inject(DecisionsStore).setRoomId('room-multi');

    const row: DecisionRowData = {
      kind: 'decision',
      key: 'decision:dec-m',
      decisionKey: 'dec-m',
      id: 'dec-m',
      question: 'Which targets?',
      context: '',
      mode: 'choice',
      multiSelect: true,
      state: 'open',
      options: [
        { id: 'o1', label: 'Web', addedBy: 'm-1' },
        { id: 'o2', label: 'CLI', addedBy: 'm-1' },
      ],
      askAgents: false,
      closesAt: null,
      createdBy: 'm-1',
      creatorName: 'Ada',
      creatorKnown: true,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      revision: 1,
      votes: [],
      tally: { result: 'no-votes', optionIds: [], tally: { o1: 0, o2: 0 }, voters: 0, people: 1 },
      settled: false,
      verified: true,
      uncounted: 0,
      viewerVoteOptionId: null,
      canVote: true,
      canManage: true,
      turnedIntoTaskId: null,
      estimate: 200,
    };

    const fixture = TestBed.createComponent(DecisionRow);
    fixture.componentRef.setInput('row', row);
    fixture.componentRef.setInput('viewerId', 'm-1');
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Select one or more');
    const checks = Array.from(el.querySelectorAll('button[role="checkbox"]')) as HTMLButtonElement[];
    expect(checks.length).toBe(2);

    checks[0].click();
    checks[1].click();
    await fixture.whenStable();
    const castBtn = Array.from(el.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Cast vote') as HTMLButtonElement;
    castBtn.click();
    await fixture.whenStable();

    expect(calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ kind: 'vote', optionId: ['o1', 'o2'] });
  });

  it('shows before-join placeholder for unresolved replies when history for newcomers is off (#456)', async () => {
    const baseRow = makeAllTwelveRows()[3] as Extract<TimelineRowView, { kind: 'message' }>;
    const beforeJoinRow: Extract<TimelineRowView, { kind: 'message' }> = {
      ...baseRow,
      id: 'm-reply-before-join',
      key: 'msg:d:m-reply-before-join',
      replyTo: {
        id: 'pre-join-msg',
        key: 'pre-join-msg',
        authorMemberId: null,
        authorName: null,
        authorKnown: false,
        text: '',
        attachmentNames: [],
        retracted: false,
        resolved: false,
        fromBeforeJoin: true,
      },
    };
    const earlierRow: Extract<TimelineRowView, { kind: 'message' }> = {
      ...beforeJoinRow,
      id: 'm-reply-earlier',
      key: 'msg:d:m-reply-earlier',
      replyTo: { ...beforeJoinRow.replyTo!, fromBeforeJoin: undefined },
    };

    const fixture = TestBed.createComponent(MessageRow);
    fixture.componentRef.setInput('row', beforeJoinRow);
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Replying to a message from before you joined');

    fixture.componentRef.setInput('row', earlierRow);
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Replying to an earlier message');
  });

  it('holds markRead and live follow across hidden -> visible tab return until settle delay', async () => {
    const { RETURN_READ_SETTLE_MS } = await import('./transcript');
    const plane = TestBed.inject(DATA_PLANE);
    const markReads: string[] = [];
    vi.spyOn(plane, 'session').mockImplementation((async (_roomId: string, call: { kind: string; messageId?: string }) => {
      if (call.kind === 'markRead' && call.messageId) markReads.push(call.messageId);
      return undefined;
    }) as DataPlane['session']);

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

    const fixture = TestBed.createComponent(Conversation);
    fixture.componentRef.setInput('roomId', 'room-conv');
    const baseMsg = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm1'
    )!;
    timelineStore.apply({ rev: 1, ops: [{ op: 'reset', rows: [baseMsg] }], window: EMPTY_WINDOW });
    await fixture.whenStable();
    expect(markReads).toEqual(['m1']);
    markReads.length = 0;

    // Simulate hiding the tab.
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'hidden';
    const prevDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      fixture.detectChanges();

      // New unread message + divider arrive on return to visible.
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      timelineStore.apply({
        rev: 2,
        ops: [
          {
            op: 'reset',
            rows: [
              baseMsg,
              { kind: 'unread-divider', key: 'unread-divider', unreadCount: 1, firstUnreadKey: 'msg:d:m-away', estimate: 36 },
              { ...baseMsg, id: 'm-away', key: 'msg:d:m-away' },
            ],
          },
        ],
        window: EMPTY_WINDOW,
      });
      fixture.detectChanges();

      // Frame 0 on return must NOT immediately markRead the unread message.
      expect(markReads).toEqual([]);
      expect(timelineStore.keys()).toContain('unread-divider');

      // After the settle grace period, markRead runs while the unread-divider remains in the timeline.
      vi.advanceTimersByTime(RETURN_READ_SETTLE_MS + 50);
      fixture.detectChanges();
      expect(markReads).toEqual(['m-away']);
      expect(timelineStore.keys()).toContain('unread-divider');
    } finally {
      vi.useRealTimers();
      if (prevDesc) Object.defineProperty(document, 'visibilityState', prevDesc);
      else delete (document as unknown as Record<string, unknown>)['visibilityState'];
    }
  });

  it('holds scroll at unread start and shows skip-to-bottom pill when desktop PWA refocuses with unread below fold', async () => {
    const { RETURN_READ_SETTLE_MS, Transcript } = await import('./transcript');
    const plane = TestBed.inject(DATA_PLANE);
    const markReads: string[] = [];
    vi.spyOn(plane, 'session').mockImplementation((async (_roomId: string, call: { kind: string; messageId?: string }) => {
      if (call.kind === 'markRead' && call.messageId) markReads.push(call.messageId);
      return undefined;
    }) as DataPlane['session']);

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

    const fixture = TestBed.createComponent(Conversation);
    fixture.componentRef.setInput('roomId', 'room-conv');
    const baseMsg = makeAllTwelveRows().find(
      (r): r is Extract<TimelineRowView, { readonly kind: 'message' }> => r.kind === 'message' && r.id === 'm1'
    )!;
    timelineStore.apply({ rev: 1, ops: [{ op: 'reset', rows: [baseMsg] }], window: EMPTY_WINDOW });
    await fixture.whenStable();
    markReads.length = 0;

    vi.useFakeTimers();
    try {
      // Desktop PWA loses window focus while remaining visible on screen.
      window.dispatchEvent(new Event('blur'));
      fixture.detectChanges();

      const transcriptEl = fixture.debugElement.query(el => el.componentInstance instanceof Transcript);
      const transcript = transcriptEl.componentInstance as {
        timeline: () => { isAtEnd: () => boolean };
      };
      const tl = transcript.timeline();
      const isAtEndSpy = vi.spyOn(tl, 'isAtEnd').mockReturnValue(false);

      // Unread messages arrive below the fold while unfocused.
      timelineStore.apply({
        rev: 2,
        ops: [
          {
            op: 'reset',
            rows: [
              baseMsg,
              { kind: 'unread-divider', key: 'unread-divider', unreadCount: 5, firstUnreadKey: 'msg:d:m2', estimate: 36 },
              { ...baseMsg, id: 'm2', key: 'msg:d:m2', text: 'New message while away' },
            ],
          },
        ],
        window: EMPTY_WINDOW,
      });
      fixture.detectChanges();
      expect(markReads).toEqual([]);

      // Bringing the desktop PWA back into focus must stay anchored at the unread start (no auto-scroll/markRead).
      window.dispatchEvent(new Event('focus'));
      fixture.detectChanges();
      vi.advanceTimersByTime(RETURN_READ_SETTLE_MS + 500);
      fixture.detectChanges();

      expect(markReads).toEqual([]);
      const pill = (fixture.nativeElement as HTMLElement).querySelector('.mr-transcript__new-pill');
      expect(pill).toBeTruthy();
      expect(pill?.textContent).toContain('5');

      // With the room unfocused the last message can fit again, without another range event on return.
      window.dispatchEvent(new Event('blur'));
      isAtEndSpy.mockReturnValue(true);
      window.dispatchEvent(new Event('focus'));
      fixture.detectChanges();
      expect(markReads).toEqual([]);
      vi.advanceTimersByTime(RETURN_READ_SETTLE_MS + 50);
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('.mr-transcript__new-pill')).toBeNull();
      expect(markReads).toEqual(['m2']);

      isAtEndSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
