import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS, type RoomSettings } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { PauseBanner } from './pause-banner';

const ROOM = '44444444-4444-4444-8444-444444444444';
const EMPTY_WINDOW = { hasOlder: false, hasNewer: false, newerUnread: 0 };

function makeAgentMessageRow(id: string, index: number): TimelineRowView {
  return {
    kind: 'message',
    key: `dev-a:${id}`,
    id,
    deviceId: 'dev-a',
    memberId: 'm-agent',
    authorName: 'Scout',
    authorKnown: true,
    authorRole: 'agent',
    authorAvatar: null,
    operatorId: 'm-human',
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
    at: 1_000_000 + index * 1000,
    replyTo: null,
    text: `hop ${String(index)}`,
    blocks: [],
    segments: [{ kind: 'text', text: `hop ${String(index)}` }],
    attachments: [],
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    estimate: 48,
  };
}

function makeHumanMentionRow(id: string, index: number): TimelineRowView {
  return {
    kind: 'message',
    key: `dev-h:${id}`,
    id,
    deviceId: 'dev-h',
    memberId: 'm-human',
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
    at: 1_000_000 + index * 1000,
    replyTo: null,
    text: '@agents Please continue.',
    blocks: [],
    segments: [{ kind: 'mention', text: '@agents', isBroadcast: true, isSelf: false }],
    attachments: [],
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    estimate: 48,
  };
}

describe('PauseBanner (per-room agent loop guard & 1-click Continue)', () => {
  async function setup(options: { agentLoopGuard?: RoomSettings['agentLoopGuard']; count: number; isHost?: boolean } = { count: 24 }) {
    const sessionCalls: Array<{ roomId: string; call: unknown }> = [];
    let failSend = false;

    const plane: DataPlane = {
      isLocal: false,
      label: 'Test',
      start: () => Promise.resolve({ deviceId: 'dev-h', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Pause Room', historyForNewcomers: false }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () => Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: (roomId, call) => {
        sessionCalls.push({ roomId, call });
        if (failSend) return Promise.reject(new Error('network error'));
        return Promise.resolve(undefined as never);
      },
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [PauseBanner],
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
        TimelineStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.setRoomId(ROOM);
    const applySettings = (preset?: RoomSettings['agentLoopGuard']) => {
      roomStore.applyStatus(preset === undefined ? 1 : 2, {
        title: 'Pause Room',
        epoch: '1',
        hostOnline: true,
        memberId: 'm-human',
        ownerId: (options.isHost ?? true) ? 'm-human' : 'm-other-host',
        deviceId: 'dev-h',
        requests: [],
        members: [
          { id: 'm-human', name: 'Ada', role: 'human' },
          { id: 'm-other-host', name: 'Host', role: 'human' },
          { id: 'm-agent', name: 'Scout', role: 'agent', operatorId: 'm-human' },
        ],
        devices: [],
        formerDevices: [],
        renames: [],
        settings: {
          ...DEFAULT_ROOM_SETTINGS,
          floor: 'people-and-agents',
          ...(preset ? { agentLoopGuard: preset } : {}),
        },
        historyForNewcomers: false,
        repositories: [],
        claims: [],
        agentInvites: [],
      });
    };
    applySettings(options.agentLoopGuard);

    const timeline = TestBed.inject(TimelineStore);
    timeline.setRoomId(ROOM);
    const rows = Array.from({ length: options.count }, (_, i) => makeAgentMessageRow(`m-${String(i)}`, i));
    timeline.apply({ rev: 1, ops: [{ op: 'reset', rows }], window: EMPTY_WINDOW });

    const fixture = TestBed.createComponent(PauseBanner);
    fixture.detectChanges();
    await fixture.whenStable();

    return {
      fixture,
      roomStore,
      timeline,
      applySettings,
      sessionCalls,
      setFailSend: (v: boolean) => {
        failSend = v;
      },
    };
  }

  it('pauses at 24 under standard, 100 under extended, and never under off', async () => {
    const standard24 = await setup({ count: 24 });
    const el24 = standard24.fixture.nativeElement as HTMLElement;
    expect(el24.querySelector('.mr-pause-banner')?.textContent).toContain('Agents paused after 24 agent messages.');

    // Switching the same 24 messages to extended clears the pause banner cleanly.
    standard24.applySettings('extended');
    standard24.fixture.detectChanges();
    expect(el24.querySelector('.mr-pause-banner')).toBeNull();

    // Extended preset pauses at 100 and displays 100 in banner copy.
    const ext100 = await setup({ agentLoopGuard: 'extended', count: 100 });
    const el100 = ext100.fixture.nativeElement as HTMLElement;
    expect(el100.querySelector('.mr-pause-banner')?.textContent).toContain('Agents paused after 100 agent messages.');

    // Off preset never displays the pause banner even above 100 messages.
    const off120 = await setup({ agentLoopGuard: 'off', count: 120 });
    expect((off120.fixture.nativeElement as HTMLElement).querySelector('.mr-pause-banner')).toBeNull();
  });

  it('renders a 1-click Continue button for humans (host or guest) that sends @agents resume and dismisses on reply', async () => {
    const guestPaused = await setup({ count: 24, isHost: false });
    const el = guestPaused.fixture.nativeElement as HTMLElement;
    const btn = el.querySelector<HTMLButtonElement>('.mr-pause-banner button');
    expect(btn?.textContent?.trim()).toBe('Continue');

    btn!.click();
    guestPaused.fixture.detectChanges();
    await guestPaused.fixture.whenStable();

    expect(guestPaused.sessionCalls).toEqual([
      { roomId: ROOM, call: { kind: 'send', text: '@agents Please continue.' } },
    ]);

    // Receiving the sent human @agents message clears the pause banner.
    guestPaused.timeline.apply({
      rev: 2,
      ops: [{ op: 'insert', after: 'dev-a:m-23', rows: [makeHumanMentionRow('m-resume', 24)] }],
      window: EMPTY_WINDOW,
    });
    guestPaused.fixture.detectChanges();
    expect(el.querySelector('.mr-pause-banner')).toBeNull();
  });
});
