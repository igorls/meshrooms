import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import { AGENT_CHAIN_LIMIT, AGENT_ROOM_LIMIT } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { FilesStore } from '../../../state/room/files-store';
import { MemberMenu } from '../../../ui/member-menu/member-menu';
import { RoomDetails } from './room-details';

const ROOM = '33333333-3333-4333-8333-333333333333';

describe('RoomDetails (Members, Shared, Rules, You)', () => {
  async function setup(options: { isHost?: boolean; isDesktopBridge?: boolean; companies?: boolean; noAgents?: boolean; replacementsWaiting?: string[] } = {}) {
    const commandCalls: Array<{ action: string; payload: unknown }> = [];
    let notifyLevel: 'mentions' | 'all' | 'off' = 'mentions';
    let failNotifyRead = false;

    const plane: DataPlane = {
      isLocal: options.isDesktopBridge ?? false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'dev-self', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Details Room', historyForNewcomers: true }),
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

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [RoomDetails],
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
        PresenceStore,
        BoardStore,
        TimelineStore,
        FilesStore,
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

    const fixture = TestBed.createComponent(RoomDetails);
    const sidePanel = TestBed.inject(SidePanelStore);
    sidePanel.openDetails('members');
    fixture.detectChanges();
    await fixture.whenStable();

    return {
      fixture,
      sidePanel,
      roomStore,
      commandCalls,
      setFailNotifyRead: (v: boolean) => {
        failNotifyRead = v;
      },
      getNotifyLevel: () => notifyLevel,
    };
  }

  it('renders 4 Aria tabs without count badges, sorts People & Agents per #161, and validates AgentRename', async () => {
    const { fixture, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;

    const tabs = Array.from(el.querySelectorAll('button[role="tab"]')).map(t =>
      t.textContent?.trim()
    );
    expect(tabs).toEqual(['Members', 'Shared', 'Rules', 'You']);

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
    const { fixture, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;
    const replaced: string[] = [];
    fixture.componentInstance.replaceAgent.subscribe(member => replaced.push(member.id));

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

    expect(replaced).toEqual(['a-work']);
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

  it('renders Shared files & repositories, Rules #162 verbatim floor options & non-host summary, and You mr-select + device controls', async () => {
    const { fixture, sidePanel, commandCalls } = await setup({ isHost: true });
    const el = fixture.nativeElement as HTMLElement;

    // Shared tab: mentioned chips + repository pin
    fixture.componentRef.setInput('sharedMessagesOverride', [
      {
        id: 'm-1',
        memberId: 'm-host',
        authorName: 'Ada',
        at: Date.now() - 10_000,
        text: 'Check https://github.com/angular/angular for updates',
        attachments: [
          {
            sha256: 'abc12345',
            name: 'design-notes.pdf',
            type: 'application/pdf',
            size: 2048,
          },
        ],
        retracted: false,
      },
    ]);
    sidePanel.setDetailsTab('shared');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.textContent).toContain('design-notes.pdf');
    // The room's images come first; this room has none.
    expect(el.querySelector('.mr-shared-images__heading')?.textContent).toContain('Images');
    expect(el.querySelector('.mr-shared-images__empty')).toBeTruthy();
    expect(el.textContent).toContain('wormdb/meshrooms');
    expect(el.textContent).toContain('Pin angular/angular');

    // Rules tab (host): #162 three verbatim floor options + danger zone inline confirm
    sidePanel.setDetailsTab('rules');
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
    expect(el.textContent).toContain('Delete room');

    // Switch to guest view to verify non-host Rules summary + Audit trail visibility + You Leave room
    const guestSetup = await setup({ isHost: false });
    guestSetup.sidePanel.setDetailsTab('rules');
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
    expect(guestEl.textContent).not.toContain('Delete room');

    guestSetup.sidePanel.setDetailsTab('you');
    guestSetup.fixture.detectChanges();
    await guestSetup.fixture.whenStable();

    expect(guestEl.querySelector('select')).toBeNull();
    expect(guestEl.querySelector('mr-notification-level mr-select')).not.toBeNull();
    expect(guestEl.querySelector('mr-locale-picker')).not.toBeNull();
    expect(guestEl.querySelector('mr-theme-picker')).not.toBeNull();
    expect(guestEl.querySelector('#browser-leave-room-btn')).not.toBeNull();

    expect(commandCalls).toEqual([]);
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
    const { fixture } = await setup({ isHost: false, companies: true, noAgents: true });
    const el = fixture.nativeElement as HTMLElement;
    let connects = 0;
    fixture.componentInstance.connectAgent.subscribe(() => {
      connects++;
    });

    expect(el.querySelectorAll('.mr-members-tab__group [mrCompanyBadge]').length).toBe(1);
    const connect = el.querySelector('.mr-members-tab__connect') as HTMLButtonElement | null;
    expect(connect?.textContent?.trim()).toBe('Connect an agent');
    connect?.click();
    expect(connects).toBe(1);
  });

  it('keeps Replace agent and Cancel replacement on agent rows in Members grouped by company', async () => {
    const { fixture, commandCalls, roomStore } = await setup({ isHost: true, companies: true, replacementsWaiting: ['a-work'] });
    const el = fixture.nativeElement as HTMLElement;
    const replaced: string[] = [];
    fixture.componentInstance.replaceAgent.subscribe(member => replaced.push(member.id));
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
    expect(replaced).toEqual(['a-work']);
  });
});
