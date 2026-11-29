import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { parseMarkdown } from '@domain/markdown';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Conversation } from './conversation';

const EMPTY_WINDOW = { hasOlder: false, hasNewer: false, newerUnread: 0 };

describe('Conversation (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  async function mountBrowserConversation() {
    const now = Date.now() - 120_000;
    const rows: TimelineRowView[] = [
      { kind: 'day', key: 'day:today', at: now, estimate: 36 },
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
        text: 'Browser check message',
        blocks: parseMarkdown('Browser check message'),
        segments: [],
        attachments: [],
        reactions: [],
        receipts: { show: true, delivered: 1, total: 1, isLocal: false },
        estimate: 56,
      },
      {
        kind: 'decision',
        key: 'dec-1',
        id: 'dec-1',
        decisionKey: 'dec-1',
        question: 'Approve dark contrast?',
        context: '',
        mode: 'choice',
        options: [
          { id: 'yes', label: 'Yes', addedBy: 'm-1' },
          { id: 'no', label: 'No', addedBy: 'm-1' },
        ],
        askAgents: false,
        closesAt: null,
        state: 'open',
        createdBy: 'm-1',
        creatorName: 'Ada',
        creatorKnown: true,
        createdAt: now + 2000,
        updatedAt: now + 2000,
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
    ];

    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
      health: async () => ({}),
      roomInfo: async () => ({ title: 'Browser Conv' }),
      roomOrigin: () => 'http://localhost',
      open: async () => undefined,
      close: async () => undefined,
      leave: () => undefined,
      forget: async () => [],
      setView: () => undefined,
      page: async () => ({ ops: [], window: EMPTY_WINDOW }),
      searchLoaded: async () => [
        {
          key: 'msg:d:m1',
          messageId: 'm1',
          kind: 'message',
          at: now + 1000,
          snippet: 'Browser check message',
          authorName: 'Ada',
        },
      ],
      command: async () => ({}),
      session: async () => undefined as never,
      avatars: { acquire: () => '', release: () => undefined },
      livePort: async () => new MessageChannel().port1,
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
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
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

    const roomStore = TestBed.inject(RoomStore);
    const timelineStore = TestBed.inject(TimelineStore);
    roomStore.setRoomId('room-browser');
    timelineStore.setRoomId('room-browser');
    roomStore.applyStatus(1, {
      title: 'Browser Conv',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-self',
      requests: [],
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'a-1', name: 'Bot', role: 'agent', operatorId: 'm-1' },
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
    timelineStore.apply({ rev: 1, ops: [{ op: 'reset', rows }], window: EMPTY_WINDOW });

    const fixture = TestBed.createComponent(Conversation);
    fixture.componentRef.setInput('roomId', 'room-browser');
    const host = fixture.nativeElement as HTMLElement;
    host.style.display = 'flex';
    host.style.height = '600px';
    await fixture.whenStable();

    return { fixture, host };
  }

  it('passes axe-core checks in light and dark themes and renders virtual rows with posinset', async () => {
    const { fixture, host } = await mountBrowserConversation();
    await expect.poll(() => host.querySelector('article[mrMessageRow]')).toBeTruthy();
    await fixture.whenStable();

    const msgRow = host.querySelector('article[mrMessageRow]');
    expect(msgRow?.getAttribute('aria-posinset')).toBe('1');
    expect(msgRow?.getAttribute('aria-setsize')).toBe('1');

    const lightResults = await axe.run(host);
    expect(lightResults.violations).toEqual([]);

    document.documentElement.setAttribute('data-theme', 'dark');
    expect(getComputedStyle(document.documentElement).colorScheme).toBe('dark');
    await Promise.all(document.getAnimations().map(a => a.finished));
    await fixture.whenStable();
    const darkResults = await axe.run(host);
    expect(darkResults.violations).toEqual([]);
  });
});
