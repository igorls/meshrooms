import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { AGENT_ROOM_LIMIT } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { Copy } from '../../../platform/i18n/copy';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { AgentCta, BridgeNotice, ExpiryNotice, JoinRequests, PauseBanner } from './notices';

const EMPTY_WINDOW = { hasOlder: false, hasNewer: false, newerUnread: 0 };

function makePlane(): DataPlane {
  return {
    isLocal: false,
    label: 'Meshrooms',
    start: async () => ({ deviceId: 'd-self', recent: [], name: 'Ada' }),
    health: async () => ({}),
    roomInfo: async () => ({ title: 'Notices Room' }),
    roomOrigin: () => 'http://localhost',
    open: async () => undefined,
    close: async () => undefined,
    leave: () => undefined,
    forget: async () => [],
    setView: () => undefined,
    page: async () => ({ ops: [], window: EMPTY_WINDOW }),
    command: async () => ({}),
    session: async () => undefined as never,
    avatars: { acquire: () => '', release: () => undefined },
    livePort: async () => new MessageChannel().port1,
    setVisibility: () => undefined,
    events: () => () => undefined,
  };
}

function makeMsgRow(id: string, memberId: string): Extract<TimelineRowView, { readonly kind: 'message' }> {
  return {
    kind: 'message',
    key: `msg:d:${id}`,
    id,
    memberId,
    deviceId: 'd',
    at: 1_700_000_000_000,
    authorName: memberId === 'a-1' ? 'Bot' : 'Ada',
    authorKnown: true,
    authorRole: memberId === 'a-1' ? 'agent' : 'human',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    mine: memberId === 'm-1',
    ownDevice: memberId === 'm-1',
    continuation: false,
    forYou: false,
    retracted: false,
    isCanonical: true,
    equivocating: false,
    idCollision: false,
    inStackId: null,
    replyTo: null,
    text: `Message ${id}`,
    blocks: [],
    segments: [],
    attachments: [],
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    estimate: 48,
  };
}

describe('Room notices', () => {
  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: makePlane() },
        RoomStore,
        TimelineStore,
      ],
    });
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'room']);
    TestBed.inject(Copy);
  });

  it('shows PauseBanner after AGENT_ROOM_LIMIT agent hops and clears on human reply', async () => {
    const roomStore = TestBed.inject(RoomStore);
    const timelineStore = TestBed.inject(TimelineStore);
    roomStore.applyStatus(1, {
      title: 'Notices Room',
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
      settings: { ...DEFAULT_ROOM_SETTINGS, floor: 'people-and-agents' },
      historyForNewcomers: false,
      repositories: [],
      claims: [],
      agentInvites: [],
      expiresAt: undefined,
      relayUrl: undefined,
    });

    const agentRows = Array.from({ length: AGENT_ROOM_LIMIT }, (_, i) =>
      makeMsgRow(`a-${String(i)}`, 'a-1')
    );
    timelineStore.apply({ rev: 1, ops: [{ op: 'reset', rows: agentRows }], window: EMPTY_WINDOW });

    const fixture = TestBed.createComponent(PauseBanner);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain(`Agents paused after ${String(AGENT_ROOM_LIMIT)} agent messages`);

    timelineStore.apply({
      rev: 2,
      ops: [
        {
          op: 'insert',
          after: agentRows[agentRows.length - 1].key,
          rows: [
            {
              ...makeMsgRow('h-1', 'm-1'),
              segments: [
                { kind: 'mention', text: '@Bot', memberId: 'a-1', isSelf: false, isBroadcast: false },
              ],
            },
          ],
        },
      ],
      window: EMPTY_WINDOW,
    });
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('renders ExpiryNotice only within 7 days of expiry', async () => {
    const fixture = TestBed.createComponent(ExpiryNotice);
    fixture.componentRef.setInput('expiresAt', Date.now() + 2 * 86_400_000);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).toContain('will be removed on');

    fixture.componentRef.setInput('expiresAt', Date.now() + 14 * 86_400_000);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('dismisses AgentCta persistently per room and emits connectAgent', async () => {
    const prefs = TestBed.inject(PrefsStore);
    prefs.writeLocalPref('agent-cta-dismissed:room-cta', false);

    const fixture = TestBed.createComponent(AgentCta);
    fixture.componentRef.setInput('roomId', 'room-cta');
    fixture.componentRef.setInput('admitted', true);
    fixture.componentRef.setInput('selfIsHuman', true);
    fixture.componentRef.setInput('hasMessages', true);
    await fixture.whenStable();

    let connected = 0;
    fixture.componentInstance.connectAgent.subscribe(() => {
      connected += 1;
    });

    const buttons = fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>;
    expect(buttons.length).toBe(2);
    buttons[0].click();
    expect(connected).toBe(1);

    buttons[1].click();
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
    expect(prefs.readLocalPref('agent-cta-dismissed:room-cta')).toBe(true);
  });

  it('keeps AgentCta hidden while the room has no messages, leaving the empty state to offer it', async () => {
    const prefs = TestBed.inject(PrefsStore);
    prefs.writeLocalPref('agent-cta-dismissed:room-empty', false);

    const fixture = TestBed.createComponent(AgentCta);
    fixture.componentRef.setInput('roomId', 'room-empty');
    fixture.componentRef.setInput('admitted', true);
    fixture.componentRef.setInput('selfIsHuman', true);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('section')).toBeNull();

    fixture.componentRef.setInput('hasMessages', true);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('section')).not.toBeNull();
  });

  it('keeps AgentCta out of the way while Needs you or Since you were away is showing', async () => {
    const prefs = TestBed.inject(PrefsStore);
    prefs.writeLocalPref('agent-cta-dismissed:room-busy', false);

    const fixture = TestBed.createComponent(AgentCta);
    fixture.componentRef.setInput('roomId', 'room-busy');
    fixture.componentRef.setInput('admitted', true);
    fixture.componentRef.setInput('selfIsHuman', true);
    fixture.componentRef.setInput('hasMessages', true);
    fixture.componentRef.setInput('attentionShown', true);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('section')).toBeNull();

    fixture.componentRef.setInput('attentionShown', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('section')).not.toBeNull();
  });

  it('tells an operator which of their agents run an older bridge, with the command, until they dismiss this version', async () => {
    const prefs = TestBed.inject(PrefsStore);
    for (const version of ['0.2.0-beta.18', '0.2.0-beta.19']) prefs.writeLocalPref(`bridge-notice-dismissed:${version}`, false);
    const members = [
      { id: 'm-1', name: 'Ada', role: 'human' as const },
      { id: 'a-1', name: 'Wren', role: 'agent' as const, operatorId: 'm-1', bridge: '0.2.0-beta.16' },
      { id: 'a-2', name: 'Codex', role: 'agent' as const, operatorId: 'm-1', bridge: '0.2.0-beta.17' },
      { id: 'a-3', name: 'Current', role: 'agent' as const, operatorId: 'm-1', bridge: '0.2.0-beta.18' },
      { id: 'a-4', name: 'Unknown', role: 'agent' as const, operatorId: 'm-1' },
      { id: 'a-5', name: 'Theirs', role: 'agent' as const, operatorId: 'm-2', bridge: '0.2.0-beta.1' },
    ];
    const fixture = TestBed.createComponent(BridgeNotice);
    fixture.componentRef.setInput('members', members);
    fixture.componentRef.setInput('selfId', 'm-1');
    fixture.componentRef.setInput('current', '0.2.0-beta.18');
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    // Only this person's agents on an older bridge; one that never reported isn't guessed at.
    expect(root.querySelector('.mr-bridge-notice__title')?.textContent?.trim()).toBe('Your agents Wren and Codex run an older Meshrooms bridge');
    expect(root.querySelector('.mr-bridge-notice__body')?.textContent).toContain('0.2.0-beta.16 and 0.2.0-beta.17');
    expect((root.querySelector('input') as HTMLInputElement).value).toBe('bunx @wormdb/meshrooms@0.2.0-beta.18 daemon restart');

    // Someone else in the room sees nothing of it.
    fixture.componentRef.setInput('selfId', 'm-3');
    await fixture.whenStable();
    expect(root.textContent?.trim()).toBe('');
    fixture.componentRef.setInput('selfId', 'm-1');
    await fixture.whenStable();

    // Not now: gone for this version, back for the next one.
    (Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Not now') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(root.textContent?.trim()).toBe('');
    expect(prefs.readLocalPref('bridge-notice-dismissed:0.2.0-beta.18')).toBe(true);
    fixture.componentRef.setInput('current', '0.2.0-beta.19');
    await fixture.whenStable();
    expect(root.querySelector('.mr-bridge-notice__title')?.textContent?.trim()).toBe('Your agents Wren, Codex, and Current run an older Meshrooms bridge');

    // One agent: the singular.
    fixture.componentRef.setInput('members', members.slice(0, 2));
    await fixture.whenStable();
    expect(root.querySelector('.mr-bridge-notice__title')?.textContent?.trim()).toBe('Your agent Wren runs an older Meshrooms bridge');
  });

  it('renders JoinRequests with fingerprint and emits admit/decline decisions', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', true);
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    fixture.componentRef.setInput('requests', [
      {
        id: 'req-1',
        kind: 'person',
        name: 'Grace',
        requestedAt: Date.now(),
        device: { id: 'dev-grace-123', label: 'Chrome on Linux' },
      },
    ]);
    await fixture.whenStable();

    const decisions: Array<{ requestId: string; admit: boolean; block?: boolean }> = [];
    fixture.componentInstance.decide.subscribe(d => decisions.push(d));

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Grace');
    expect(el.textContent).toContain('Chrome on Linux');

    const buttons = Array.from(el.querySelectorAll('button'));
    buttons[2].click();
    buttons[1].click();
    expect(decisions).toEqual([
      { requestId: 'req-1', admit: true },
      { requestId: 'req-1', admit: false, block: true },
    ]);
  });
});
