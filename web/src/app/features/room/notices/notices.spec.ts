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
import { JoinRequests } from './join-requests';
import { hostSeenPref } from './became-host-notice';
import { AgentCta, BecameHostNotice, BridgeNotice, ExpiryNotice, PauseBanner } from './notices';
import { TrustNotice } from './trust-notice';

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

  it('tells the new host they are the host until they close it, once for each handover', async () => {
    const prefs = TestBed.inject(PrefsStore);
    const mount = async (inputs: object) => {
      const fixture = TestBed.createComponent(BecameHostNotice);
      const all = { roomId: 'r-1', isHost: true, selfId: 'm-1', members: [{ id: 'm-1', name: 'Ada' }, { id: 'm-2', name: 'Bia' }], ...inputs };
      for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      return { fixture, band: () => el.querySelector('.mr-became-host'), live: () => el.querySelector('[role=status]')?.textContent?.trim(), button: (name: string) => Array.from(el.querySelectorAll('button')).find(b => b.textContent?.trim() === name)! };
    };
    const first = { id: 'host:3', at: 1, from: 'm-2', to: 'm-1' };
    try {
      // The room's first host, someone who is no longer the host, and everyone else see nothing.
      expect((await mount({})).band()).toBeNull();
      expect((await mount({ handovers: [first], isHost: false })).band()).toBeNull();
      expect((await mount({ handovers: [{ ...first, to: 'm-2' }], isHost: true })).band()).toBeNull();

      // It appears while the room is open, and says who did it.
      const open = await mount({ isHost: false });
      open.fixture.componentRef.setInput('isHost', true);
      open.fixture.componentRef.setInput('handovers', [first]);
      await open.fixture.whenStable();
      expect(open.band()?.textContent).toContain('You’re now the host of this room');
      expect(open.band()?.textContent).toContain('Bia made you the host. You can let people in, remove them and change the room’s rules.');
      expect(open.live()).toContain('You’re now the host of this room. Bia made you the host.');

      // Not closed yet: it is still there the next time the room opens. Closed, it is not.
      const again = await mount({ handovers: [first] });
      expect(again.band()).not.toBeNull();
      again.button('Got it').click();
      await again.fixture.whenStable();
      expect([again.band(), again.live()]).toEqual([null, '']);
      expect((await mount({ handovers: [first] })).band()).toBeNull();

      // Made host again later: said again, also where who did it is not known. The rules button opens them and closes it.
      const later = await mount({ handovers: [first, { id: 'host:9', at: 2, to: 'm-1' }] });
      expect(later.band()?.textContent).toContain('You can let people in');
      expect(later.band()?.textContent).not.toContain('made you the host');
      let opened = 0;
      later.fixture.componentInstance.openRules.subscribe(() => { opened += 1; });
      later.button('See the rules').click();
      await later.fixture.whenStable();
      expect([opened, later.band()]).toEqual([1, null]);
    } finally {
      prefs.writeLocalPref(hostSeenPref('r-1'), null);
    }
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

  it('renders TrustNotice only while this device waits to be listed, naming the members list’s own action', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');

    fixture.componentRef.setInput('waiting', true);
    await TestBed.inject(TranslationService).ensureNamespaces(['pane']);
    await fixture.whenStable();
    const el = (fixture.nativeElement as HTMLElement).querySelector('[data-trust-notice]');
    expect(el?.getAttribute('role')).toBe('status');
    // The label is the members list's string itself: the notice and the menu can never name the action differently.
    const label = TestBed.inject(Copy).select('pane')().roomSettings.members.confirmDevice;
    expect(label).toBe('Confirm their device');
    expect(el?.textContent?.trim()).toBe(
      `This device is linked. It can read and send once the room’s host lists it. If this does not change, ask the host to choose “${label}” for you in the members list.`
    );

    fixture.componentRef.setInput('waiting', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('renders TrustNotice while the room roster is stale, saying everything is held, and clears when it is renewed', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('stale', true);
    await fixture.whenStable();
    const el = (fixture.nativeElement as HTMLElement).querySelector('[data-trust-notice="stale"]');
    expect(el?.getAttribute('role')).toBe('status');
    expect(el?.textContent?.trim()).toBe(
      'This device hasn’t had a renewed device list from the room’s host for over a week, so it sends nothing and takes nothing new from other devices. Messages wait here and go out once a newer list arrives. Check your connection; if this goes on, the host’s device may be offline.'
    );

    fixture.componentRef.setInput('stale', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('renders TrustNotice while another device holds a newer roster the service has not delivered, after stale and before waiting', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('behind', true);
    fixture.componentRef.setInput('waiting', true);
    await fixture.whenStable();
    let lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('behind');
    expect(lines[0]?.getAttribute('role')).toBe('status');
    expect(lines[0]?.textContent?.trim()).toBe(
      'Another device in this room has a newer device list than this one, and the room service hasn’t delivered it here. Until it does, this device sends nothing and takes nothing new from other devices; messages wait here, and it keeps trying.'
    );

    fixture.componentRef.setInput('stale', true);
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('stale');

    fixture.componentRef.setInput('stale', false);
    fixture.componentRef.setInput('behind', false);
    fixture.componentRef.setInput('waiting', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('renders TrustNotice on the host while the room service does not accept the device lists it signed, after lost and before stale', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('unpublished', 'retrying');
    fixture.componentRef.setInput('waiting', true);
    await fixture.whenStable();
    let lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('unpublished');
    expect(lines[0]?.getAttribute('role')).toBe('status');
    expect(lines[0]?.textContent?.trim()).toBe(
      'The room service isn’t accepting this room’s device list from this device, the room’s host, so the other members haven’t received the latest change. This device keeps sending it.'
    );

    fixture.componentRef.setInput('unpublished', 'full');
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('unpublished-full');
    expect(lines[0]?.textContent?.trim()).toBe(
      'The room service hasn’t accepted this room’s device list from this device, the room’s host, for many changes in a row, so the other members haven’t received them. This device keeps sending them, and makes no more changes to the list until the service accepts them.'
    );

    fixture.componentRef.setInput('lost', true);
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('lost');

    fixture.componentRef.setInput('lost', false);
    fixture.componentRef.setInput('unpublished', undefined);
    fixture.componentRef.setInput('waiting', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('renders TrustNotice on the host that ignored a device list it did not sign as an information line, after every hold', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('ignoredRoster', true);
    await fixture.whenStable();
    let lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('ignored-roster');
    expect(lines[0]?.getAttribute('role')).toBe('status');
    expect(lines[0]?.textContent?.trim()).toBe(
      'The room service showed a device list for this room that this device didn’t sign. This device hosts the room, so it ignored that list and goes on hosting as before. Nothing is needed from you.'
    );

    fixture.componentRef.setInput('unpublished', 'retrying');
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('unpublished');

    fixture.componentRef.setInput('unpublished', undefined);
    fixture.componentRef.setInput('ignoredRoster', false);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent?.trim()).toBe('');
  });

  it('renders TrustNotice when this device must open a room link from the host to take the current device list, after lost and before the rest', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('relink', true);
    fixture.componentRef.setInput('unpublished', 'retrying');
    fixture.componentRef.setInput('stale', true);
    await fixture.whenStable();
    let lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('relink');
    expect(lines[0]?.getAttribute('role')).toBe('status');
    expect(lines[0]?.textContent?.trim()).toBe(
      'This device was away longer than the room service keeps the room’s device lists, so it can’t check the current one against the one it has. Open a fresh room link from the host to bring it up to date.'
    );

    fixture.componentRef.setInput('lost', true);
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('lost');

    fixture.componentRef.setInput('lost', false);
    fixture.componentRef.setInput('relink', false);
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('unpublished');
  });

  it('renders TrustNotice when the room host changed while this device was away, with the host it knows, the current list’s and the link’s, after lost and before relink', async () => {
    const anchored = 'ab'.repeat(32), served = 'cd'.repeat(32), link = 'ef'.repeat(16);
    const group = (id: string) => (id.slice(0, 32).match(/.{4}/g) ?? []).join(' ');
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('hostChanged', { anchored, served });
    fixture.componentRef.setInput('relink', true);
    await fixture.whenStable();
    let lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('host-changed');
    expect(lines[0]?.getAttribute('role')).toBe('status');
    const text = () => lines[0]?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    // The service can cause this (a claimed gap and a roster a key of its own signed): the page asks the person to check
    // with the host directly, and never presents rejoining as the fix.
    expect(text()).toContain('The room service is presenting a different host for this room than the one this device trusts');
    expect(text()).toContain('Ask the host outside this room');
    expect(text()).toContain('A new invite is safe only if the fingerprint the host gave you directly matches the one the invite names');
    expect(text()).not.toContain('join again');
    expect(text()).toContain(`Host this device trusts: ${group(anchored)}`);
    // Round 9: the host the service presents is not shown: an invite from whoever presents it would match it.
    expect(text()).not.toContain(group(served));
    expect(text()).not.toContain('Host the room link you opened names');

    fixture.componentRef.setInput('hostChanged', { anchored, served, link });
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(text()).toContain(`Host the room link you opened names: ${group(link)}`);

    fixture.componentRef.setInput('lost', true);
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('lost');
    fixture.componentRef.setInput('lost', false);
    fixture.componentRef.setInput('hostChanged', undefined);
    await fixture.whenStable();
    lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('relink');
  });

  it('renders TrustNotice when this device lost the room roster, before any other trust line, and clears when it verifies one again', async () => {
    const fixture = TestBed.createComponent(TrustNotice);
    fixture.componentRef.setInput('lost', true);
    fixture.componentRef.setInput('waiting', true);
    fixture.componentRef.setInput('stale', true);
    fixture.componentRef.setInput('behind', true);
    await fixture.whenStable();
    const lines = (fixture.nativeElement as HTMLElement).querySelectorAll('[data-trust-notice]');
    expect(lines.length).toBe(1);
    expect(lines[0]?.getAttribute('data-trust-notice')).toBe('lost');
    expect(lines[0]?.getAttribute('role')).toBe('status');
    expect(lines[0]?.textContent?.trim()).toBe(
      'This device can no longer verify the room’s device list, so it sends nothing and takes nothing from other devices. To rejoin, open a fresh invite link from the host.'
    );

    fixture.componentRef.setInput('lost', false);
    fixture.componentRef.setInput('waiting', false);
    fixture.componentRef.setInput('stale', false);
    fixture.componentRef.setInput('behind', false);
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
    expect((root.querySelector('input') as HTMLInputElement).value).toBe('bun x @wormdb/meshrooms@0.2.0-beta.18 daemon restart');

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
        device: { id: 'dev-grace-123', label: 'Chrome on Linux', publicKey: 'grace-key' },
      },
    ]);
    await fixture.whenStable();

    const decisions: Array<{ requestId: string; admit: boolean; block?: boolean; expectKey?: string }> = [];
    fixture.componentInstance.decide.subscribe(d => decisions.push(d));

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Grace');
    expect(el.textContent).toContain('Chrome on Linux');

    const button = (label: string) =>
      Array.from(el.querySelectorAll('button')).find(b => b.textContent?.trim() === label)!;
    button('Admit').click();
    button('Decline & block').click();
    expect(decisions).toEqual([
      // Admitting carries the key whose fingerprint was shown: the host's device vouches only for it.
      { requestId: 'req-1', admit: true, expectKey: 'grace-key' },
      { requestId: 'req-1', admit: false, block: true },
    ]);
  });

  it('ticks everything for a person when new members see everything, never for an agent, and sends only what is ticked', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', true);
    fixture.componentRef.setInput('offerShare', true);
    fixture.componentRef.setInput('offerHistory', true);
    fixture.componentRef.setInput('newcomers', 'all');
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    const device = (id: string) => ({ id, label: 'Chrome on Linux', publicKey: `${id}-key` });
    fixture.componentRef.setInput('requests', [
      { id: 'req-1', kind: 'person', name: 'Grace', requestedAt: Date.now(), device: device('dev-grace') },
      { id: 'req-2', kind: 'agent', name: 'Scout', operatorId: 'm-1', requestedAt: Date.now(), device: device('dev-scout') },
    ]);
    await fixture.whenStable();
    const decisions: unknown[] = [];
    fixture.componentInstance.decide.subscribe(d => decisions.push(d));
    const rows = () => Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.mr-room-requests__row'));
    const ticks = (row: number) => Array.from(rows()[row]!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    expect(ticks(0).map(t => t.checked)).toEqual([true, true]);
    expect(ticks(1).map(t => t.checked)).toEqual([false, false]);
    expect(rows()[1]!.textContent).toContain('AI provider');
    expect(rows()[0]!.textContent).not.toContain('AI provider');
    const admit = (row: number) => (rows()[row]!.querySelector('.mr-room-requests__admit') as HTMLButtonElement).click();
    admit(0);
    admit(1);
    // The host can still leave the earlier messages out for this person.
    ticks(0)[0]!.click();
    await fixture.whenStable();
    admit(0);
    expect(decisions).toEqual([
      { requestId: 'req-1', admit: true, expectKey: 'dev-grace-key', shareWorkspace: true, shareHistory: true },
      { requestId: 'req-2', admit: true, expectKey: 'dev-scout-key' },
      { requestId: 'req-1', admit: true, expectKey: 'dev-grace-key', shareWorkspace: true },
    ]);
    // Under the other settings nothing comes ticked.
    fixture.componentRef.setInput('newcomers', 'since');
    fixture.componentRef.setInput('requests', [{ id: 'req-3', kind: 'person', name: 'Lin', requestedAt: Date.now(), device: device('dev-lin') }]);
    await fixture.whenStable();
    expect(ticks(0).map(t => t.checked)).toEqual([false, false]);
  });

  it('with history off, offers the host an unticked share of the documents and canvas on a new member, sent only when ticked', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', true);
    fixture.componentRef.setInput('offerShare', true);
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    const device = (id: string) => ({ id, label: 'Chrome on Linux', publicKey: `${id}-key` });
    fixture.componentRef.setInput('requests', [
      { id: 'req-1', kind: 'person', name: 'Grace', requestedAt: Date.now(), device: device('dev-grace') },
      // Another device of a member already in: no share box (the member has it or not already).
      { id: 'req-2', kind: 'person', name: 'Ada', requestedAt: Date.now(), device: device('dev-ada-2'), linkedMemberId: 'm-1' },
    ]);
    await fixture.whenStable();
    const decisions: unknown[] = [];
    fixture.componentInstance.decide.subscribe(d => decisions.push(d));
    const el = fixture.nativeElement as HTMLElement;
    const boxes = el.querySelectorAll<HTMLInputElement>('.mr-room-requests__share input[type="checkbox"]');
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.checked).toBe(false);
    expect(el.textContent).toContain('earlier ones included');
    const admitGrace = () => el.querySelectorAll('.mr-room-requests__row')[0]!.querySelectorAll('button')[2] as HTMLButtonElement;
    admitGrace().click();
    boxes[0]!.click();
    await fixture.whenStable();
    admitGrace().click();
    expect(decisions).toEqual([
      { requestId: 'req-1', admit: true, expectKey: 'dev-grace-key' },
      { requestId: 'req-1', admit: true, expectKey: 'dev-grace-key', shareWorkspace: true },
    ]);
  });

  it('shows the host that an agent request replaces an agent already in the room, not a new one', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', true);
    fixture.componentRef.setInput('members', [
      { id: 'm-1', name: 'Ada', role: 'human' },
      { id: 'm-2', name: 'Sam', role: 'human' },
      { id: 'a-1', name: 'Release Coordinator', role: 'agent', operatorId: 'm-2' },
    ]);
    fixture.componentRef.setInput('requests', [
      {
        id: 'req-2',
        kind: 'agent',
        name: 'Deploy Coordinator',
        state: 'pending',
        expiresAt: Date.now() + 60_000,
        operatorId: 'm-2',
        replaceMemberId: 'a-1',
        device: { id: 'dev-agent-456', label: 'Agent on build-02' },
      },
    ]);
    await fixture.whenStable();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    // The agent's current name, and what admitting does: replace its agent app, operated by Sam.
    expect(text).toContain('Release Coordinator');
    expect(text).toContain('Replaces the agent app behind Release Coordinator · operated by Sam');
    expect(text).not.toContain('Deploy Coordinator');
  });

  it('shows a companion as confirmed only when a statement from its member checked out on this device; otherwise as unconfirmed, with its key', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', true);
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    const companion = (id: string, key: string) => ({
      id, kind: 'companion', name: 'Companion device', state: 'pending', expiresAt: Date.now() + 60_000, linkedMemberId: 'm-1',
      device: { id: `dev-${id}`, label: 'Phone', publicKey: key },
    });
    fixture.componentRef.setInput('requests', [companion('req-a', 'real-key'), companion('req-b', 'planted-key')]);
    fixture.componentRef.setInput('attestedRequests', ['req-a']);
    await fixture.whenStable();
    const rows = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.mr-room-requests__row'));
    expect(rows[0]!.textContent).toContain('Confirmed companion device');
    expect(rows[1]!.textContent).not.toContain('Confirmed companion device');
    expect(rows[1]!.textContent).toContain("Says it is this person's device, unconfirmed. Check the key with them before you admit it.");
    // The service's link alone confirms nothing: with no statement checked, neither row is confirmed.
    fixture.componentRef.setInput('attestedRequests', []);
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('Confirmed companion device');
    // Admitting the unconfirmed one carries the key whose fingerprint was shown.
    const decisions: unknown[] = [];
    fixture.componentInstance.decide.subscribe(d => decisions.push(d));
    (Array.from(rows[1]!.querySelectorAll('button')).at(-1) as HTMLButtonElement).click();
    expect(decisions).toEqual([{ requestId: 'req-b', admit: true, expectKey: 'planted-key' }]);
  });

  it('hides unlinked companion requests from the host waiting banner until their owner links them', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', true);
    fixture.componentRef.setInput('members', [{ id: 'm-1', name: 'Ada', role: 'human' }]);
    fixture.componentRef.setInput('requests', [
      {
        id: 'req-unlinked',
        kind: 'companion',
        name: 'Companion device',
        state: 'pending',
        expiresAt: Date.now() + 60_000,
        device: { id: 'dev-unlinked', label: 'Mac (Chrome)', publicKey: 'key-unlinked' },
      },
    ]);
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).querySelector('.mr-room-requests')).toBeNull();
  });

  it('shows JoinRequests to a non-host Admin while hiding companion requests targeting Host or another Admin', async () => {
    const fixture = TestBed.createComponent(JoinRequests);
    fixture.componentRef.setInput('isHost', false);
    fixture.componentRef.setInput('isAdmin', true);
    fixture.componentRef.setInput('selfId', 'm-admin-1');
    fixture.componentRef.setInput('ownerId', 'm-host');
    fixture.componentRef.setInput('adminIds', ['m-admin-1', 'm-admin-2']);
    fixture.componentRef.setInput('members', [
      { id: 'm-host', name: 'Ada', role: 'human' },
      { id: 'm-admin-1', name: 'Grace', role: 'human' },
      { id: 'm-admin-2', name: 'Cora', role: 'human' },
      { id: 'm-reg', name: 'Dan', role: 'human' },
    ]);
    const dev = (id: string) => ({ id, label: 'Phone', publicKey: `${id}-key` });
    fixture.componentRef.setInput('requests', [
      { id: 'req-person', kind: 'person', name: 'Carol', state: 'pending', expiresAt: Date.now() + 60_000, device: dev('d-carol') },
      { id: 'req-host-comp', kind: 'companion', name: 'Companion', state: 'pending', expiresAt: Date.now() + 60_000, linkedMemberId: 'm-host', device: dev('d-host-2') },
      { id: 'req-other-admin-comp', kind: 'companion', name: 'Companion', state: 'pending', expiresAt: Date.now() + 60_000, linkedMemberId: 'm-admin-2', device: dev('d-cora-2') },
      { id: 'req-own-comp', kind: 'companion', name: 'Companion', state: 'pending', expiresAt: Date.now() + 60_000, linkedMemberId: 'm-admin-1', device: dev('d-grace-2') },
      { id: 'req-reg-comp', kind: 'companion', name: 'Companion', state: 'pending', expiresAt: Date.now() + 60_000, linkedMemberId: 'm-reg', device: dev('d-dan-2') },
    ]);
    await fixture.whenStable();

    const names = () =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.mr-room-requests__name')).map(n =>
        n.textContent?.trim()
      );
    // Non-host Admin sees Carol, own companion (Grace), and regular member companion (Dan) — never Host Ada or Admin Cora!
    expect(names()).toEqual(['Carol', 'Grace', 'Dan']);

    // Host sees all five!
    fixture.componentRef.setInput('isHost', true);
    await fixture.whenStable();
    expect(names()).toEqual(['Carol', 'Ada', 'Cora', 'Grace', 'Dan']);

    // Regular member sees none!
    fixture.componentRef.setInput('isHost', false);
    fixture.componentRef.setInput('isAdmin', false);
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).querySelector('.mr-room-requests')).toBeNull();
  });
});
