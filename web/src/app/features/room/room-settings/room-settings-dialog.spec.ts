import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { AGENT_CHAIN_LIMIT, AGENT_ROOM_LIMIT } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { BoardStore } from '../../../state/room/board-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { FilesStore } from '../../../state/room/files-store';
import { DIALOG_DATA, DIALOG_REF } from '../../../ui/dialog/dialog';
import { MemberMenu } from '../../../ui/member-menu/member-menu';
import { RoomImages } from '../room-images';
import { RoomSettingsDialog, type RoomSettingsData, type RoomSettingsNext, type RoomSettingsPage } from './room-settings-dialog';

const ROOM = '33333333-3333-4333-8333-333333333333';

describe('RoomSettingsDialog (General, Members, Notifications, Rules, You in this room)', () => {
  async function setup(options: { isHost?: boolean; isDesktopBridge?: boolean; companies?: boolean; noAgents?: boolean; replacementsWaiting?: string[]; page?: RoomSettingsPage; people?: number } = {}) {
    const commandCalls: Array<{ action: string; payload: unknown }> = [];
    let notifyLevel: 'mentions' | 'all' | 'off' = 'mentions';
    let failNotifyRead = false;

    const plane: DataPlane = {
      isLocal: options.isDesktopBridge ?? false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'dev-self', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Details Room', newcomers: 'since' as const }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: (_roomId, action, payload) => {
        commandCalls.push({ action, payload });
        return Promise.resolve({});
      },
      session: () => Promise.resolve(undefined as never),
      avatars: { acquire: () => '', release: () => undefined },
      roomNotifications: {
        read: () => {
          if (failNotifyRead) return Promise.reject(new Error('offline'));
          return Promise.resolve(notifyLevel);
        },
        save: (_roomId, level) => {
          notifyLevel = level;
          return Promise.resolve(level);
        },
      },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    const page = signal<RoomSettingsPage>(options.page ?? 'members');
    /** What the dialog closed with, once per close. */
    const closed: (RoomSettingsNext | undefined)[] = [];
    const data: RoomSettingsData = {
      roomId: ROOM,
      page,
      title: signal('Details Room'),
      selfName: signal('Ada'),
      avatarUrls: signal({}),
      replyAuthorsByMember: signal({}),
      offerShare: signal(false),
      offerHistory: signal(false),
      localAgentFocusRequest: signal(null),
    };

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [RoomSettingsDialog],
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
        { provide: DIALOG_DATA, useValue: data },
        { provide: DIALOG_REF, useValue: { close: (next?: RoomSettingsNext) => closed.push(next) } },
        RoomStore,
        PresenceStore,
        BoardStore,
        TimelineStore,
        FilesStore,
        RoomImages,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const now = Date.now();
    const isHost = options.isHost ?? true;
    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Details Room',
      epoch: '1',
      hostOnline: true,
      memberId: isHost ? 'm-host' : 'm-guest',
      ownerId: 'm-host',
      deviceId: isHost ? 'd-host-1' : 'd-guest-1',
      requests: [],
      members: [
        { id: 'm-host', name: 'Ada', role: 'human', ...(options.companies ? { company: { id: 'c-1', name: 'Brightwater Software' } } : {}) },
        { id: 'm-guest', name: 'Bia', role: 'human' },
        ...Array.from({ length: options.people ?? 0 }, (_, i) => ({ id: `m-more-${String(i)}`, name: `Person ${String(i)}`, role: 'human' as const })),
        ...(options.noAgents
          ? []
          : [
              { id: 'a-idle', name: 'Alpha', role: 'agent' as const, operatorId: 'm-host', harness: 'Codex' },
              {
                id: 'a-work',
                name: 'Zeta',
                role: 'agent' as const,
                operatorId: 'm-host',
                harness: 'Claude Code',
                model: 'opus',
              },
            ]),
      ],
      devices: [
        { id: 'd-host-1', label: 'Desktop Chrome', memberId: 'm-host', publicKey: 'pk-1', admittedAt: now - 1000 },
        { id: 'd-guest-1', label: 'Phone Safari', memberId: 'm-guest', publicKey: 'pk-2', admittedAt: now - 1000 },
        { id: 'd-a-work', label: 'Bridge', memberId: 'a-work', publicKey: 'pk-3', admittedAt: now - 1000 },
        { id: 'd-a-idle', label: 'Bridge', memberId: 'a-idle', publicKey: 'pk-4', admittedAt: now - 1000 },
      ],
      formerDevices: [],
      renames: [],
      settings: {
        ...DEFAULT_ROOM_SETTINGS,
        floor: 'people-and-agents',
        historyForNewcomers: true,
      },
      historyForNewcomers: true,
      repositories: ['wormdb/meshrooms'],
      claims: [],
      agentInvites: [],
      replacementsWaiting: (options.replacementsWaiting ?? []).map(replaceMemberId => ({ replaceMemberId, expiresAt: now + 600_000 })),
    });

    const presenceStore = TestBed.inject(PresenceStore);
    presenceStore.apply(1, {
      connected: ['d-host-1', 'd-a-work', 'd-a-idle'],
      activity: {
        'd-a-work': {
          state: 'working',
          since: now - 120_000,
          heartbeat: now - 5_000,
          receivedAt: now - 5_000,
          note: 'Auditing pane specs',
        },
        'd-a-idle': {
          state: 'idle',
          since: now - 600_000,
          heartbeat: now - 5_000,
          receivedAt: now - 5_000,
        },
      },
    });

    const fixture = TestBed.createComponent(RoomSettingsDialog);
    fixture.detectChanges();
    await fixture.whenStable();

    return {
      fixture,
      page,
      closed,
      roomStore,
      commandCalls,
      setFailNotifyRead: (v: boolean) => {
        failNotifyRead = v;
      },
      getNotifyLevel: () => notifyLevel,
    };
  }

  it('lists its five pages with how many members there are, sorts People & Agents per #161, and validates AgentRename', async () => {
    const { fixture, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;

    const tabs = Array.from(el.querySelectorAll('button[role="tab"]')).map(t =>
      t.querySelector('span')?.textContent?.trim()
    );
    expect(tabs).toEqual(['General', 'Members', 'Notifications', 'Rules', 'You in this room']);
    expect(el.querySelector('[data-room-settings-tab="members"] .mr-room-settings__count')?.textContent).toBe('4');

    const peopleNames = Array.from(el.querySelectorAll('mr-person-row .mr-person-row__title bdi')).map(
      n => n.textContent?.trim()
    );
    expect(peopleNames).toEqual(['Ada', 'Bia']);
    expect(el.querySelector('mr-person-row .mr-chip')?.textContent?.trim()).toBe('Host');

    // Working agent sorts before Idle agent regardless of alphabetical order
    const agentNames = Array.from(el.querySelectorAll('mr-agent-row .mr-agent-row__title bdi')).map(
      n => n.textContent?.trim()
    );
    expect(agentNames).toEqual(['Zeta', 'Alpha']);
    // Each agent's runtime line leads with its app's mark
    const marks = Array.from(el.querySelectorAll('mr-agent-row .mr-agent-row__meta svg[data-agent-mark]')).map(svg =>
      svg.getAttribute('data-agent-mark')
    );
    expect(marks).toEqual(['claude', 'codex']);
    expect(el.textContent).toContain('Working · 2 min');
    expect(el.textContent).toContain('Idle · 10 min');
    expect(el.textContent).toContain('Auditing pane specs');

    // Open menu on Zeta -> Rename -> reject reserved 'agents' then submit valid name
    const menuTriggers = Array.from(el.querySelectorAll('mr-agent-row mr-member-menu button'));
    (menuTriggers[0] as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();

    const renameItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
      m => m.textContent?.trim() === 'Rename'
    ) as HTMLButtonElement;
    renameItem.click();
    fixture.detectChanges();
    await fixture.whenStable();

    const input = el.querySelector('mr-agent-rename input') as HTMLInputElement;
    input.value = 'agents';
    input.dispatchEvent(new Event('input'));
    (el.querySelector('mr-agent-rename form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    expect(el.querySelector('mr-agent-rename [role="alert"]')?.textContent).toContain('reserved');

    input.value = 'Scout Prime';
    input.dispatchEvent(new Event('input'));
    (el.querySelector('mr-agent-rename form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(commandCalls).toContainEqual({
      action: 'rename',
      payload: { memberId: 'a-work', name: 'Scout Prime' },
    });
  });

  it('offers Replace agent to the person who operates the agent and hands the agent up to open the link dialog', async () => {
    const { fixture, commandCalls, closed } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;

    const menuTriggers = Array.from(el.querySelectorAll('mr-agent-row mr-member-menu button'));
    (menuTriggers[0] as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();

    const items = Array.from(document.querySelectorAll('[role="menuitem"]')).map(m => m.textContent?.trim());
    // Before Remove agent: replacing keeps the agent, removing ends it.
    expect(items.indexOf('Replace agent')).toBeGreaterThan(-1);
    expect(items.indexOf('Replace agent')).toBeLessThan(items.indexOf('Remove agent'));
    const replaceItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
      m => m.textContent?.trim() === 'Replace agent'
    ) as HTMLButtonElement;
    replaceItem.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(closed).toEqual([{ kind: 'replace', member: expect.objectContaining({ id: 'a-work' }) }]);
    // Choosing it sends nothing yet: the link is made in the dialog.
    expect(commandCalls.filter(c => c.action === 'agent-invite')).toEqual([]);
  });

  it('while a replacement waits for the host, its operator can cancel it from the agent row, which then offers Replace agent again', async () => {
    const { fixture, commandCalls, roomStore } = await setup({ isHost: true, replacementsWaiting: ['a-work'] });
    const el = fixture.nativeElement as HTMLElement;
    const menuItems = async (row: number) => {
      const trigger = el.querySelectorAll('mr-agent-row mr-member-menu button')[row] as HTMLButtonElement;
      trigger.click();
      fixture.detectChanges();
      await fixture.whenStable();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
      return items;
    };
    const rows = Array.from(el.querySelectorAll('mr-agent-row'));
    const zeta = rows.findIndex(r => r.textContent?.includes('Zeta'));

    const waiting = await menuItems(zeta);
    const labels = waiting.map(m => m.textContent?.trim());
    expect(labels).toContain('Cancel replacement');
    expect(labels).not.toContain('Replace agent');
    waiting.find(m => m.textContent?.trim() === 'Cancel replacement')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(commandCalls.filter(c => c.action === 'agent-invite')).toEqual([
      { action: 'agent-invite', payload: { replaceMemberId: 'a-work', cancel: true } },
    ]);

    // The room service no longer lists it: the row is back to its usual menu.
    roomStore.applyStatus(2, { replacementsWaiting: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    const zetaMenu = fixture.debugElement.queryAll(By.css('mr-agent-row'))[zeta]!.query(By.directive(MemberMenu));
    const after = (zetaMenu.componentInstance as MemberMenu).actions().map(a => a.label);
    expect(after).toContain('Replace agent');
    expect(after).not.toContain('Cancel replacement');
  });

  it('marks a member whose device the host has not confirmed yet, and clears it once confirmed', async () => {
    const { fixture, roomStore } = await setup({ isHost: false });
    const el = fixture.nativeElement as HTMLElement;
    const notes = () => Array.from(el.querySelectorAll('.mr-person-row__note, .mr-agent-row__note'))
      .map(n => n.textContent?.trim())
      .filter(t => t === 'A device is waiting for the host to confirm it');
    expect(notes()).toEqual([]);

    roomStore.applyStatus(2, { trust: { unconfirmed: ['d-guest-1', 'd-a-idle'], waiting: false } });
    fixture.detectChanges();
    await fixture.whenStable();
    const guestRow = Array.from(el.querySelectorAll('mr-person-row')).find(r => r.textContent?.includes('Bia'));
    const hostRow = Array.from(el.querySelectorAll('mr-person-row')).find(r => r.textContent?.includes('Ada'));
    const idleRow = Array.from(el.querySelectorAll('mr-agent-row')).find(r => r.textContent?.includes('Alpha'));
    expect(guestRow?.querySelector('.mr-person-row__note')?.textContent?.trim()).toBe('A device is waiting for the host to confirm it');
    expect(hostRow?.querySelector('.mr-person-row__note')).toBeNull();
    expect(idleRow?.textContent).toContain('A device is waiting for the host to confirm it');
    expect(notes().length).toBe(2);

    roomStore.applyStatus(3, { trust: { unconfirmed: [], waiting: false } });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(notes()).toEqual([]);
  });

  it('offers the host Confirm their device only while this device holds a verified roster', async () => {
    const { fixture, roomStore } = await setup({ isHost: true });
    const biaActions = () => {
      const row = fixture.debugElement.queryAll(By.css('mr-person-row')).find(r => (r.nativeElement as HTMLElement).textContent?.includes('Bia'));
      const menu = row?.query(By.directive(MemberMenu));
      return menu ? (menu.componentInstance as MemberMenu).actions().map(a => a.label) : [];
    };
    // A device waits, but no roster names the host: who hosts is the room service's word, so nothing is offered.
    roomStore.applyStatus(2, { trust: { unconfirmed: ['d-guest-1'], waiting: false } });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(biaActions()).not.toContain('Confirm their device');

    roomStore.applyStatus(3, { trust: { unconfirmed: ['d-guest-1'], waiting: false, host: 'd-host-1' } });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(biaActions()).toContain('Confirm their device');
  });

  it('never offers Cancel replacement to someone who does not operate the agent', async () => {
    const { fixture } = await setup({ isHost: false, replacementsWaiting: ['a-work'] });
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('mr-agent-row mr-member-menu').length).toBe(0);
    expect(el.textContent).not.toContain('Cancel replacement');
  });

  it('offers no Replace agent to people who do not operate the agent', async () => {
    const { fixture } = await setup({ isHost: false });
    const el = fixture.nativeElement as HTMLElement;
    // The guest operates neither agent: nothing to replace, so no menu on either row.
    expect(el.querySelectorAll('mr-agent-row mr-member-menu').length).toBe(0);
  });

  it('renders Rules #162 verbatim floor options & non-host summary, and keeps deleting to the host and leaving to everyone else', async () => {
    const { fixture, page, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;

    // Rules tab (host): #162 three verbatim floor options + danger zone inline confirm
    page.set('rules');
    fixture.detectChanges();
    await fixture.whenStable();

    const floorLabels = Array.from(el.querySelectorAll('.mr-floor-control__title')).map(f =>
      f.textContent?.trim()
    );
    expect(floorLabels).toEqual(['Only people', 'People and agents', 'Every message']);
    const loopGuardLabels = Array.from(el.querySelectorAll('.mr-loop-guard-control__title')).map(g =>
      g.textContent?.trim()
    );
    expect(loopGuardLabels).toEqual(['Standard (24)', 'Extended (100)', 'Unlimited (Off)']);
    expect(el.textContent).toContain('Off disables runaway-loop protection');

    const loopButtons = Array.from(el.querySelectorAll<HTMLButtonElement>('.mr-loop-guard-control__option'));
    loopButtons[1]!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    loopButtons[2]!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(commandCalls).toEqual([
      { action: 'settings', payload: { agentLoopGuard: 'extended' } },
      { action: 'settings', payload: { agentLoopGuard: 'off' } },
    ]);
    commandCalls.length = 0;

    expect(el.textContent).toContain('Open audit trail…');
    expect(Array.from(el.querySelectorAll('[mrSettingsGroup] h4')).map(h => h.textContent?.trim())).toEqual([
      'Agents',
      'Joining',
      'Decisions',
      'Audit trail',
    ]);
    page.set('general');
    await fixture.whenStable();
    expect(el.querySelector('.mr-room-general__delete')?.textContent?.trim()).toBe('Delete room');
    page.set('you');
    await fixture.whenStable();
    expect(el.querySelector('#browser-leave-room-btn')).toBeNull();

    // Switch to guest view to verify non-host Rules summary + Audit trail visibility + You Leave room
    const guestSetup = await setup({ isHost: false });
    guestSetup.page.set('rules');
    guestSetup.fixture.detectChanges();
    await guestSetup.fixture.whenStable();

    const guestEl = guestSetup.fixture.nativeElement as HTMLElement;
    expect(guestEl.textContent).toContain(
      `Agents pause after ${String(AGENT_CHAIN_LIMIT)} agent messages in a row in one thread, or ${String(AGENT_ROOM_LIMIT)} in the room`
    );
    expect(guestEl.textContent).toContain('Agent message limit: Standard (24 room messages / 8 per thread).');

    guestSetup.roomStore.applyStatus(2, {
      title: 'Details Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-guest',
      ownerId: 'm-host',
      deviceId: 'd-guest-1',
      requests: [],
      members: guestSetup.roomStore.members(),
      devices: guestSetup.roomStore.devices(),
      formerDevices: [],
      renames: [],
      settings: {
        ...DEFAULT_ROOM_SETTINGS,
        floor: 'people-and-agents',
        agentLoopGuard: 'extended',
      },
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });
    guestSetup.fixture.detectChanges();
    await guestSetup.fixture.whenStable();
    expect(guestEl.textContent).toContain('Agents pause after 25 agent messages in a row in one thread, or 100 in the room');
    expect(guestEl.textContent).toContain('Agent message limit: Extended (100 room messages / 25 per thread).');
    expect(guestEl.textContent).toContain('Open audit trail…');
    guestSetup.page.set('general');
    await guestSetup.fixture.whenStable();
    expect(guestEl.textContent).not.toContain('Delete room');
    expect(guestEl.querySelector('[data-room-name]')).toBeNull();
    expect(guestEl.querySelector('mr-room-tone-picker')).not.toBeNull();

    guestSetup.page.set('notifications');
    await guestSetup.fixture.whenStable();
    expect(guestEl.querySelector('select')).toBeNull();
    expect(guestEl.querySelector('mr-notification-level mr-select')).not.toBeNull();

    guestSetup.page.set('you');
    guestSetup.fixture.detectChanges();
    await guestSetup.fixture.whenStable();

    // The app's language and appearance are in the app's own Settings, not in a room's.
    expect(guestEl.querySelector('mr-locale-picker, mr-theme-picker')).toBeNull();
    expect(guestEl.querySelector('#browser-leave-room-btn')).not.toBeNull();

    expect(commandCalls).toEqual([]);
  });

  it('lets the host choose what new members can see, one of three, and tells everyone else which', async () => {
    const { fixture, page, roomStore, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;
    const since = Date.UTC(2026, 11, 28, 15, 7);
    const trust = { unconfirmed: [], waiting: false, host: 'd-host-1' };
    const show = async (rev: number, parts: Parameters<typeof roomStore.applyStatus>[1]) => {
      roomStore.applyStatus(rev, parts);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    page.set('rules');
    await show(2, { trust: { ...trust, newcomers: { mode: 'since', since } } });
    const options = () => Array.from(el.querySelectorAll<HTMLButtonElement>('.mr-newcomers-control__option'));
    const chosen = () => options().map(o => o.getAttribute('aria-pressed'));
    expect(options()[0]!.textContent).toContain('Only what’s sent after they join');
    expect(options()[1]!.textContent).toContain('Everything, including earlier messages');
    expect(options()[2]!.textContent).toContain('Everything since December 28, 2026');
    expect(chosen()).toEqual(['false', 'false', 'true']);

    options()[1]!.click();
    await fixture.whenStable();
    expect(commandCalls).toEqual([{ action: 'settings', payload: { newcomers: 'all' } }]);
    // Shown as chosen, and as not in force yet, until the signed device list carries it.
    await show(3, { trust: { ...trust, newcomers: { mode: 'since', since }, asked: { history: 'all' } } });
    expect(chosen()).toEqual(['false', 'true', 'false']);
    expect(el.querySelector('.mr-newcomers-control__note')?.textContent).toContain('once this device has signed it');
    await show(4, {
      settings: { ...DEFAULT_ROOM_SETTINGS, historyForNewcomers: false, newcomers: 'all' },
      historyForNewcomers: false,
      trust: { ...trust, newcomers: { mode: 'all', since } },
    });
    expect(chosen()).toEqual(['false', 'true', 'false']);
    expect(options()[2]!.textContent).toContain('Everything from now on');

    const guest = await setup({ isHost: false });
    guest.page.set('rules');
    guest.roomStore.applyStatus(2, { settings: { ...DEFAULT_ROOM_SETTINGS, newcomers: 'all' }, historyForNewcomers: false });
    guest.fixture.detectChanges();
    await guest.fixture.whenStable();
    const guestEl = guest.fixture.nativeElement as HTMLElement;
    expect(guestEl.querySelector('mr-newcomers-control')).toBeNull();
    expect(guestEl.textContent).toContain('New people can see everything, including earlier messages, when the host admits them.');
  });

  it('lets the host choose when decisions close, and tells everyone else', async () => {
    const { fixture, page, commandCalls } = await setup({ isHost: true });
    page.set('rules');
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const control = el.querySelector('mr-decision-rules-control') as HTMLElement;
    expect(control.textContent).toContain('Majority of people');
    expect(control.textContent).toContain('No deadline');

    const pick = async (index: number, label: string) => {
      control.querySelectorAll<HTMLElement>('[role="combobox"]')[index]!.click();
      await fixture.whenStable();
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        o => o.textContent?.trim() === label
      )!;
      option.click();
      await fixture.whenStable();
    };
    await pick(0, '2 votes');
    expect(control.textContent).toContain('A tie waits for another vote');
    await pick(1, '1 day');
    expect(commandCalls).toEqual([
      { action: 'settings', payload: { decisionRules: { minVotes: 2 } } },
      { action: 'settings', payload: { decisionRules: { minVotes: 2, closeAfterHours: 24 } } },
    ]);

    const guest = await setup({ isHost: false });
    guest.page.set('rules');
    await guest.fixture.whenStable();
    const guestEl = guest.fixture.nativeElement as HTMLElement;
    expect(guestEl.querySelector('mr-decision-rules-control')).toBeNull();
    expect(guestEl.textContent).toContain('Decisions close once a majority of people makes the result certain.');
    expect(guestEl.textContent).toContain('Decisions have no deadline unless whoever asks sets one.');
  });

  it('offers no way to give earlier messages to someone already here: that is settled when they join', async () => {
    const { fixture, roomStore } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;
    roomStore.applyStatus(2, { trust: { unconfirmed: [], waiting: false, host: 'd-host-1', newcomers: { mode: 'all', since: 1 }, withoutWorkspace: ['m-guest'] } });
    fixture.detectChanges();
    await fixture.whenStable();
    const labels = fixture.debugElement.queryAll(By.directive(MemberMenu)).flatMap(m => (m.componentInstance as MemberMenu).actions().map(a => a.label));
    expect(labels).toContain('Share documents and canvas');
    expect(labels.filter(l => /earlier/i.test(l))).toEqual([]);
    expect(el.textContent).not.toContain('earlier messages');
  });

  it('groups Members by company when more than one is in the room, agents under their operator', async () => {
    const { fixture } = await setup({ isHost: false, companies: true });
    const el = fixture.nativeElement as HTMLElement;

    const groups = Array.from(el.querySelectorAll('.mr-members-tab__group'));
    expect(groups.map(g => g.getAttribute('aria-label'))).toEqual([
      'Brightwater Software in this room',
      'People with no company in this room',
    ]);
    expect(groups[0].querySelector('[mrCompanyBadge]')?.textContent?.trim()).toBe('Brightwater Software');
    // Bia views the room and has no company, so the other company is not marked as hers.
    expect(groups[0].textContent).not.toContain('your company');
    const rows = Array.from(groups[0].querySelectorAll('mr-person-row, mr-agent-row')).map(r => r.tagName.toLowerCase());
    expect(rows).toEqual(['mr-person-row', 'mr-agent-row', 'mr-agent-row']);
    expect(groups[0].querySelectorAll('.mr-members-tab__under').length).toBe(2);
    expect(groups[1].querySelector('.mr-person-row__title bdi')?.textContent?.trim()).toBe('Bia');
  });
  it('keeps Connect agent in Members grouped by company when the room has no agent yet', async () => {
    const { fixture, closed } = await setup({ isHost: false, companies: true, noAgents: true });
    const el = fixture.nativeElement as HTMLElement;

    expect(el.querySelectorAll('.mr-members-tab__group [mrCompanyBadge]').length).toBe(1);
    const connect = el.querySelector('[data-members-connect]') as HTMLButtonElement | null;
    expect(connect?.textContent?.trim()).toBe('Connect an agent');
    connect?.click();
    expect(closed).toEqual([{ kind: 'invite', tab: 'agent' }]);
  });

  it('keeps Replace agent and Cancel replacement on agent rows in Members grouped by company', async () => {
    const { fixture, commandCalls, roomStore, closed } = await setup({ isHost: true, companies: true, replacementsWaiting: ['a-work'] });
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.mr-members-tab__group [mrCompanyBadge]').length).toBe(1);

    const groupedRows = () => fixture.debugElement.queryAll(By.css('.mr-members-tab__group mr-agent-row'));
    const zeta = groupedRows().findIndex(r => (r.nativeElement as HTMLElement).textContent?.includes('Zeta'));
    expect(zeta).toBeGreaterThan(-1);
    const actionsOf = (row: number) =>
      (groupedRows()[row]!.query(By.directive(MemberMenu)).componentInstance as MemberMenu).actions().map(a => a.label);
    expect(actionsOf(zeta)).toContain('Cancel replacement');
    expect(actionsOf(zeta)).not.toContain('Replace agent');

    (groupedRows()[zeta]!.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('mr-member-menu button')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[])
      .find(m => m.textContent?.trim() === 'Cancel replacement')!
      .click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(commandCalls.filter(c => c.action === 'agent-invite')).toEqual([
      { action: 'agent-invite', payload: { replaceMemberId: 'a-work', cancel: true } },
    ]);

    roomStore.applyStatus(2, { replacementsWaiting: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(actionsOf(zeta)).toContain('Replace agent');
    expect(actionsOf(zeta)).not.toContain('Cancel replacement');
    const menu = groupedRows()[zeta]!.query(By.directive(MemberMenu)).componentInstance as MemberMenu;
    menu.chose.emit(menu.actions().find(a => a.label === 'Replace agent')!.id);
    expect(closed).toEqual([{ kind: 'replace', member: expect.objectContaining({ id: 'a-work' }) }]);
  });

  it('guards Make host by host-device signing readiness and target non-delegated device eligibility, and never flashes transferredNotice on failure', async () => {
    const { fixture, roomStore } = await setup({ isHost: true, noAgents: true });

    const biaMenuActions = () => {
      const rows = fixture.debugElement.queryAll(By.css('mr-person-row'));
      const bia = rows.find(r => (r.nativeElement as HTMLElement).textContent?.includes('Bia'))!;
      const menu = bia.query(By.directive(MemberMenu));
      return menu ? (menu.componentInstance as MemberMenu).actions().map(a => a.label) : [];
    };

    // 1. Primary host device (`trust.host === deviceId`) with confirmed non-delegated target device -> Make host available!
    roomStore.applyStatus(2, {
      relayUrl: 'wss://relay.example/api/relay/v1',
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(roomStore.canTransferHost()).toBe(true);
    expect(biaMenuActions()).toContain('Make host');

    // 2. Target with unconfirmed-only device -> Make host hidden until confirmed!
    roomStore.applyStatus(3, {
      trust: { unconfirmed: ['d-guest-1'], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    expect(biaMenuActions()).not.toContain('Make host');

    // 3. Target with delegated-only (`certified`) device -> Make host hidden until listed directly in roster!
    roomStore.applyStatus(4, {
      trust: { unconfirmed: [], certified: ['d-guest-1'], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    expect(biaMenuActions()).not.toContain('Make host');

    // 4. Secondary host device without `canFailoverHost` -> Make host hidden; with `canFailoverHost: true` -> shown!
    roomStore.applyStatus(5, {
      trust: { unconfirmed: [], waiting: false, host: 'd-host-other' },
    });
    fixture.detectChanges();
    expect(roomStore.canTransferHost()).toBe(false);
    expect(biaMenuActions()).not.toContain('Make host');

    roomStore.applyStatus(6, {
      trust: { unconfirmed: [], waiting: false, host: 'd-host-other', canFailoverHost: true },
    });
    fixture.detectChanges();
    expect(roomStore.canTransferHost()).toBe(true);
    expect(biaMenuActions()).toContain('Make host');

    // 5. Held room or relay room before genesis roster -> canTransferHost false!
    roomStore.applyStatus(7, {
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1', held: true },
    });
    fixture.detectChanges();
    expect(roomStore.canTransferHost()).toBe(false);

    roomStore.applyStatus(8, {
      relayUrl: 'wss://relay.example/api/relay/v1',
      trust: { unconfirmed: [], waiting: false },
    });
    fixture.detectChanges();
    expect(roomStore.canTransferHost()).toBe(false);

    // 6. Failed transfer-host surfaces error on roomStore and NEVER emits transferredNotice!
    roomStore.applyStatus(9, {
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    const plane = TestBed.inject(DATA_PLANE);
    const origCommand = plane.command.bind(plane);
    plane.command = (_roomId, action) => {
      if (action === 'transfer-host') {
        return Promise.reject(Object.assign(new Error('unsent'), { code: 'host-transfer-unsent' }));
      }
      return origCommand(_roomId, action, {});
    };

    const clickMakeHost = async () => {
      const el = fixture.nativeElement as HTMLElement;
      const biaRow = Array.from(el.querySelectorAll('mr-person-row')).find(r => r.textContent?.includes('Bia'))!;
      biaRow.querySelector<HTMLButtonElement>('mr-member-menu button')!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[])
        .find(m => m.textContent?.trim() === 'Make host')!
        .click();
      fixture.detectChanges();
      await fixture.whenStable();
      const confirmBtn = Array.from(biaRow.querySelectorAll<HTMLButtonElement>('mr-inline-confirm button')).find(
        b => b.textContent?.trim() === 'Make host'
      )!;
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();
      await fixture.whenStable();
    };

    await clickMakeHost();

    expect(roomStore.notice()).toBeNull();
    expect((roomStore.error() as { code?: string } | null)?.code).toBe('host-transfer-unsent');

    // 7. Retry succeeding emits transferredNotice cleanly!
    plane.command = origCommand;
    await clickMakeHost();

    expect(roomStore.error()).toBeNull();
    expect(roomStore.notice()).toBe('Bia is now the host of this room.');
  });

  it('walks the pages with the arrow keys, Home and End, and the page that takes the focus is shown', async () => {
    const { fixture, page } = await setup({ page: 'general' });
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    const key = async (name: string) => {
      const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
      el.querySelector('[role="tab"][aria-selected="true"]')!.dispatchEvent(event);
      await fixture.whenStable();
      return event;
    };
    expect((await key('ArrowDown')).defaultPrevented).toBe(true);
    expect(page()).toBe('members');
    expect(document.activeElement?.getAttribute('data-room-settings-tab')).toBe('members');
    expect(Array.from(el.querySelectorAll('[role="tab"]')).map(t => t.getAttribute('tabindex'))).toEqual(['-1', '0', '-1', '-1', '-1']);
    await key('End');
    expect(page()).toBe('you');
    await key('ArrowDown');
    expect(page()).toBe('you');
    await key('Home');
    expect(page()).toBe('general');
    expect(el.querySelector('[data-room-settings-page]')?.getAttribute('data-room-settings-page')).toBe('general');
  });

  it('renames the room from General, and says what is wrong with a name without sending it', async () => {
    const { fixture, commandCalls } = await setup({ isHost: true, page: 'general' });
    const el = fixture.nativeElement as HTMLElement;
    const input = el.querySelector<HTMLInputElement>('[data-room-name]')!;
    const save = el.querySelector<HTMLButtonElement>('[data-room-name-save]')!;
    expect(input.value).toBe('Details Room');
    expect(save.disabled).toBe(true);
    const submit = async (name: string) => {
      input.value = name;
      input.dispatchEvent(new Event('input'));
      await fixture.whenStable();
      input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
      await fixture.whenStable();
    };
    await submit('   ');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('#mr-room-name-error')?.textContent?.trim()).toBeTruthy();
    expect(commandCalls).toEqual([]);

    await submit('  Launch room ');
    expect(el.querySelector('#mr-room-name-error')).toBeNull();
    expect(commandCalls).toEqual([{ action: 'settings', payload: { title: 'Launch room' } }]);
  });

  it('finds a member by name once the room has many, and offers no search in a small one', async () => {
    const small = await setup();
    expect((small.fixture.nativeElement as HTMLElement).querySelector('[data-member-search]')).toBeNull();

    const { fixture } = await setup({ people: 8 });
    const el = fixture.nativeElement as HTMLElement;
    const search = el.querySelector<HTMLInputElement>('[data-member-search]')!;
    search.value = 'person 3';
    search.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(Array.from(el.querySelectorAll('mr-person-row bdi')).map(n => n.textContent)).toEqual(['Person 3']);
    expect(el.querySelectorAll('mr-agent-row').length).toBe(0);
  });

  it('says what a change answered inside the dialog, not what the room said before it opened', async () => {
    const { fixture, roomStore } = await setup();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.mr-room-settings__feedback')).toBeNull();
    roomStore.setNotice('Bia was removed');
    await fixture.whenStable();
    const feedback = el.querySelector<HTMLElement>('.mr-room-settings__feedback')!;
    expect(feedback.textContent).toContain('Bia was removed');
    feedback.querySelector('button')!.click();
    await fixture.whenStable();
    expect(el.querySelector('.mr-room-settings__feedback')).toBeNull();
    expect(roomStore.notice()).toBeNull();
  });

  it('leaves for what is asked for elsewhere: invite, the phone, the audit trail', async () => {
    const { fixture, page, closed } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;
    const press = async (selector: string) => {
      el.querySelector<HTMLButtonElement>(selector)!.click();
      await fixture.whenStable();
    };
    await press('[data-members-invite]');
    page.set('you');
    await fixture.whenStable();
    await press('[data-connect-phone]');
    page.set('rules');
    await fixture.whenStable();
    await press('.mr-rules-tab__audit');
    expect(closed).toEqual([{ kind: 'invite', tab: 'person' }, { kind: 'phone' }, { kind: 'audit' }]);
  });

  it('enforces the Multi-Admin permission matrix across Host, Admin, legacy-peer Admin, and regular Member views', async () => {
    const { fixture, page, roomStore, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;
    const said = () => el.querySelector('.mr-room-settings__feedback')?.textContent ?? '';

    const actionsFor = (selector: string, name: string) => {
      const row = fixture.debugElement
        .queryAll(By.css(selector))
        .find(r => (r.nativeElement as HTMLElement).textContent?.includes(name));
      const menu = row?.query(By.directive(MemberMenu));
      return menu ? (menu.componentInstance as MemberMenu).actions().map(a => a.label) : [];
    };

    // 1. Host with verified roster sees Make admin, Make host, Remove on eligible human Bia and Delete room on General.
    roomStore.applyStatus(2, {
      relayUrl: 'wss://relay.example/api/relay/v1',
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(roomStore.canManageAdmins()).toBe(true);
    expect(actionsFor('mr-person-row', 'Bia')).toEqual(['Make admin', 'Make host', 'Remove']);
    page.set('general');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.textContent).toContain('Delete room');
    page.set('members');
    fixture.detectChanges();
    await fixture.whenStable();

    // Unconfirmed or delegated-only target device hides Make admin; MAX_ROOM_ADMINS (16) also hides Make admin.
    roomStore.applyStatus(3, {
      trust: { unconfirmed: ['d-guest-1'], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    expect(actionsFor('mr-person-row', 'Bia')).not.toContain('Make admin');

    roomStore.applyStatus(4, {
      trust: { unconfirmed: [], certified: ['d-guest-1'], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    expect(actionsFor('mr-person-row', 'Bia')).not.toContain('Make admin');

    roomStore.applyStatus(5, {
      adminIds: Array.from({ length: 16 }, (_, i) => `m-adm-${String(i)}`),
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    expect(actionsFor('mr-person-row', 'Bia')).not.toContain('Make admin');

    // Failed set-admins surfaces error on roomStore and NEVER says it was done.
    roomStore.applyStatus(6, {
      adminIds: [],
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    const plane = TestBed.inject(DATA_PLANE);
    const origCommand = plane.command.bind(plane);
    plane.command = (_roomId, action, payload) => {
      if (action === 'set-admins') {
        return Promise.reject(Object.assign(new Error('unsent'), { code: 'set-admins-unsent' }));
      }
      return origCommand(_roomId, action, payload);
    };

    const choosePersonAction = async (name: string, label: string) => {
      const row = Array.from(el.querySelectorAll('mr-person-row')).find(r => r.textContent?.includes(name))!;
      row.querySelector<HTMLButtonElement>('mr-member-menu button')!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      (Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[])
        .find(m => m.textContent?.trim() === label)!
        .click();
      fixture.detectChanges();
      await fixture.whenStable();
      const confirmBtn = Array.from(row.querySelectorAll<HTMLButtonElement>('mr-inline-confirm button')).find(
        b => b.textContent?.trim() === label
      )!;
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();
      await fixture.whenStable();
    };

    await choosePersonAction('Bia', 'Make admin');
    expect(said()).not.toContain('is now a room admin');
    expect((roomStore.error() as { code?: string } | null)?.code).toBe('set-admins-unsent');

    // Succeeding set-admins says so and shows Admin badge + Remove admin once status reflects it.
    plane.command = origCommand;
    await choosePersonAction('Bia', 'Make admin');
    expect(roomStore.error()).toBeNull();
    expect(commandCalls).toContainEqual({ action: 'set-admins', payload: { adminIds: ['m-guest'] } });
    expect(said()).toContain('Bia is now a room admin.');

    roomStore.applyStatus(7, {
      adminIds: ['m-guest'],
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1' },
    });
    fixture.detectChanges();
    await fixture.whenStable();
    const biaRow = Array.from(el.querySelectorAll('mr-person-row')).find(r => r.textContent?.includes('Bia'))!;
    expect(biaRow.querySelector('.mr-chip.is-admin')?.textContent?.trim()).toBe('Admin');
    expect(actionsFor('mr-person-row', 'Bia')).toEqual(['Remove admin', 'Make host', 'Remove']);

    // Demoting sends empty adminIds and says so.
    commandCalls.length = 0;
    await choosePersonAction('Bia', 'Remove admin');
    expect(commandCalls).toContainEqual({ action: 'set-admins', payload: { adminIds: [] } });
    expect(said()).toContain('Bia is no longer a room admin.');

    // 2. Non-host Admin view: unlocks Rules, regular-member removal, agent rename/removal; hides Host-only actions.
    const adminSetup = await setup({ isHost: false });
    const now = Date.now();
    adminSetup.roomStore.applyStatus(2, {
      memberId: 'm-guest',
      ownerId: 'm-host',
      adminIds: ['m-guest', 'm-admin-2'],
      deviceId: 'd-guest-1',
      members: [
        { id: 'm-host', name: 'Ada', role: 'human' },
        { id: 'm-guest', name: 'Bia', role: 'human' },
        { id: 'm-admin-2', name: 'Cora', role: 'human' },
        { id: 'm-regular', name: 'Dan', role: 'human' },
        { id: 'a-work', name: 'Zeta', role: 'agent', operatorId: 'm-host', harness: 'Claude Code' },
      ],
      devices: [
        { id: 'd-host-1', label: 'Desktop', memberId: 'm-host', publicKey: 'pk-1', admittedAt: now - 1000 },
        { id: 'd-guest-1', label: 'Desktop', memberId: 'm-guest', publicKey: 'pk-2', admittedAt: now - 1000 },
        { id: 'd-admin-2', label: 'Desktop', memberId: 'm-admin-2', publicKey: 'pk-3', admittedAt: now - 1000 },
        { id: 'd-regular', label: 'Desktop', memberId: 'm-regular', publicKey: 'pk-4', admittedAt: now - 1000 },
        { id: 'd-a-work', label: 'Bridge', memberId: 'a-work', publicKey: 'pk-5', admittedAt: now - 1000 },
      ],
      settings: { ...DEFAULT_ROOM_SETTINGS, floor: 'humans-first', historyForNewcomers: false },
      historyForNewcomers: false,
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1', isAdmin: true, canAdminRoster: true },
    });
    adminSetup.fixture.detectChanges();
    await adminSetup.fixture.whenStable();

    expect(adminSetup.roomStore.isHost()).toBe(false);
    expect(adminSetup.roomStore.isAdmin()).toBe(true);
    expect(adminSetup.roomStore.canManageRoom()).toBe(true);
    expect(adminSetup.roomStore.canManageAdmins()).toBe(false);
    expect(adminSetup.roomStore.canTransferHost()).toBe(false);
    expect(adminSetup.roomStore.canAdminSign()).toBe(true);
    expect(adminSetup.roomStore.canOfferHistory()).toBe(true);
    expect(adminSetup.roomStore.canOfferWorkspace()).toBe(true);

    const adminActionsFor = (selector: string, name: string) => {
      const row = adminSetup.fixture.debugElement
        .queryAll(By.css(selector))
        .find(r => (r.nativeElement as HTMLElement).textContent?.includes(name));
      const menu = row?.query(By.directive(MemberMenu));
      return menu ? (menu.componentInstance as MemberMenu).actions().map(a => a.label) : [];
    };

    const adminEl = adminSetup.fixture.nativeElement as HTMLElement;
    const adminBadges = Array.from(adminEl.querySelectorAll('mr-person-row .mr-chip.is-admin')).map(b =>
      b.textContent?.trim()
    );
    expect(adminBadges).toEqual(['Admin', 'Admin']);
    // Admin CANNOT act on Host Ada or fellow Admin Cora (no Make/Remove admin, no Make host, no Remove).
    expect(adminActionsFor('mr-person-row', 'Ada')).toEqual([]);
    expect(adminActionsFor('mr-person-row', 'Cora')).toEqual([]);
    // Admin CAN remove regular member Dan (but NOT Make admin or Make host).
    expect(adminActionsFor('mr-person-row', 'Dan')).toEqual(['Remove']);
    // Admin CAN rename and remove an agent operated by someone else (but NOT Replace agent).
    expect(adminActionsFor('mr-agent-row', 'Zeta')).toEqual(['Rename', 'Remove agent']);

    // Admin unlocks Rules settings controls, including Newcomers, while Delete room stays strictly Host-only.
    adminSetup.page.set('rules');
    adminSetup.fixture.detectChanges();
    await adminSetup.fixture.whenStable();
    expect(adminEl.querySelector('mr-floor-control')).not.toBeNull();
    expect(adminEl.querySelector('mr-newcomers-control')).not.toBeNull();
    expect(
      Array.from(adminEl.querySelectorAll<HTMLButtonElement>('.mr-newcomers-control__option')).every(
        b => !b.disabled
      )
    ).toBe(true);
    // On General an admin can rename the room, but not delete it.
    adminSetup.page.set('general');
    adminSetup.fixture.detectChanges();
    await adminSetup.fixture.whenStable();
    expect(adminEl.querySelector('[data-room-name]')).not.toBeNull();
    expect(adminEl.textContent).not.toContain('Delete room');
    adminSetup.page.set('rules');
    adminSetup.fixture.detectChanges();
    await adminSetup.fixture.whenStable();

    // Graceful degradation when legacy v2 peers lack `roomAdmins` (`canAdminRoster` absent): Newcomers disables cleanly.
    adminSetup.roomStore.applyStatus(3, {
      trust: { unconfirmed: [], waiting: false, host: 'd-host-1', isAdmin: true },
    });
    adminSetup.fixture.detectChanges();
    await adminSetup.fixture.whenStable();
    expect(adminSetup.roomStore.canAdminSign()).toBe(false);
    expect(adminSetup.roomStore.canOfferHistory()).toBe(false);
    expect(
      Array.from(adminEl.querySelectorAll<HTMLButtonElement>('.mr-newcomers-control__option')).every(
        b => b.disabled
      )
    ).toBe(true);
    expect(adminEl.querySelector('.mr-newcomers-control__note')?.textContent).toContain('support room admins');

    // Admin can still leave the room from You in this room.
    adminSetup.page.set('you');
    adminSetup.fixture.detectChanges();
    await adminSetup.fixture.whenStable();
    expect(adminEl.querySelector('#browser-leave-room-btn')).not.toBeNull();

    // 3. Regular member sees Admin badge, no moderation controls, no Rules controls, no Delete room.
    const regularSetup = await setup({ isHost: false });
    regularSetup.roomStore.applyStatus(2, {
      memberId: 'm-regular',
      ownerId: 'm-host',
      adminIds: ['m-guest'],
      deviceId: 'd-regular',
      members: [
        { id: 'm-host', name: 'Ada', role: 'human' },
        { id: 'm-guest', name: 'Bia', role: 'human' },
        { id: 'm-regular', name: 'Dan', role: 'human' },
      ],
      devices: [
        { id: 'd-host-1', label: 'Desktop', memberId: 'm-host', publicKey: 'pk-1', admittedAt: now - 1000 },
        { id: 'd-guest-1', label: 'Desktop', memberId: 'm-guest', publicKey: 'pk-2', admittedAt: now - 1000 },
        { id: 'd-regular', label: 'Desktop', memberId: 'm-regular', publicKey: 'pk-4', admittedAt: now - 1000 },
      ],
    });
    regularSetup.fixture.detectChanges();
    await regularSetup.fixture.whenStable();
    const regularEl = regularSetup.fixture.nativeElement as HTMLElement;
    expect(regularSetup.roomStore.isAdmin()).toBe(false);
    expect(regularEl.querySelectorAll('mr-person-row .mr-chip.is-admin').length).toBe(1);
    expect(regularEl.querySelectorAll('mr-person-row mr-member-menu').length).toBe(0);
    regularSetup.page.set('rules');
    regularSetup.fixture.detectChanges();
    await regularSetup.fixture.whenStable();
    expect(regularEl.querySelector('mr-floor-control')).toBeNull();
    regularSetup.page.set('general');
    regularSetup.fixture.detectChanges();
    await regularSetup.fixture.whenStable();
    expect(regularEl.querySelector('[data-room-name]')).toBeNull();
    expect(regularEl.textContent).not.toContain('Delete room');
  });
});
