import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS, type BrowserMember } from '@domain/browser/protocol';
import type { RoleLease, RoleOptIn } from '@domain/browser/roles';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { Select } from '../../../ui/select/select';
import { AgentRow } from './agent-row';
import { RulesTab } from './rules-tab';

const ROOM_ID_VAL = '11111111-1111-4111-8111-111111111111';
const HOST_ID = '22222222-2222-4222-8222-222222222222';
const GUEST_ID = '33333333-3333-4333-8333-333333333333';
const AGENT_A = '44444444-4444-4444-8444-444444444444';
const AGENT_B = '55555555-5555-4555-8555-555555555555';

const MEMBERS: readonly BrowserMember[] = [
  { id: HOST_ID, name: 'Host', role: 'human' },
  { id: GUEST_ID, name: 'Guest', role: 'human' },
  { id: AGENT_A, name: 'CuratorBot', role: 'agent', operatorId: GUEST_ID },
  { id: AGENT_B, name: 'HelperBot', role: 'agent', operatorId: HOST_ID },
];

function makeFakePlane(
  commandCalls: Array<{ action: string; payload: Record<string, unknown> }>,
  shouldFail: () => boolean = () => false
): DataPlane {
  return {
    isLocal: false,
    label: 'Test plane',
    start: () => Promise.resolve({ deviceId: 'dev-1', recent: [], name: 'Host' }),
    health: () => Promise.resolve({}),
    roomInfo: () => Promise.resolve({ title: 'Roles Room' }),
    roomOrigin: () => 'http://localhost',
    open: () => Promise.resolve(),
    close: () => Promise.resolve(),
    leave: () => undefined,
    forget: () => Promise.resolve([]),
    setView: () => undefined,
    page: () => Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: (_roomId, action, payload) => {
      commandCalls.push({ action, payload });
      if (shouldFail()) return Promise.reject(new Error('Refused by server'));
      return Promise.resolve({});
    },
    session: () => Promise.resolve(undefined as never),
    avatars: { acquire: () => '', release: () => undefined },
    livePort: () => Promise.resolve(new MessageChannel().port1),
    setVisibility: () => undefined,
    events: () => () => undefined,
  };
}

@Component({
  imports: [RulesTab],
  template: `<section mrRulesTab [roomIdInput]="roomId"></section>`,
})
class RulesHost {
  readonly roomId = ROOM_ID_VAL;
}

@Component({
  imports: [AgentRow],
  template: `
    <mr-agent-row
      [member]="agent()"
      [self]="self()"
      [ownerId]="ownerId"
      [members]="members"
      [activity]="{ state: 'online' }"
      [isCurator]="isCurator()"
      [curatorOptedIn]="curatorOptedIn()"
      (toggleCuratorOptIn)="toggles.push($event)"
    />
  `,
})
class AgentRowHost {
  readonly agent = signal<BrowserMember>(MEMBERS[2]);
  readonly self = signal<BrowserMember>(MEMBERS[1]);
  readonly ownerId = HOST_ID;
  readonly members = MEMBERS;
  readonly isCurator = signal(false);
  readonly curatorOptedIn = signal(false);
  readonly toggles: Array<{ readonly member: BrowserMember; readonly optedIn: boolean }> = [];
}

describe('CuratorControl & RulesTab', () => {
  async function setupRules(options: {
    viewerId: string;
    members?: readonly BrowserMember[];
    curatorMode?: 'off' | 'auto' | 'manual';
    manualMemberId?: string;
    leases?: readonly RoleLease[];
    optIns?: readonly RoleOptIn[];
    shouldFail?: () => boolean;
  }) {
    const commandCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        { provide: DATA_PLANE, useValue: makeFakePlane(commandCalls, options.shouldFail) },
        { provide: ROOM_ID, useValue: ROOM_ID_VAL },
        RoomStore,
        RoomCommands,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pane']);
    const store = TestBed.inject(RoomStore);
    store.applyStatus(1, {
      title: 'Roles Room',
      memberId: options.viewerId,
      ownerId: HOST_ID,
      members: options.members ?? MEMBERS,
      settings: {
        ...DEFAULT_ROOM_SETTINGS,
        curator:
          options.curatorMode === 'manual'
            ? { mode: 'manual', memberId: options.manualMemberId ?? AGENT_A }
            : { mode: options.curatorMode ?? 'off' },
      },
      roleLeases: options.leases ?? [],
      roleOptIns: options.optIns ?? [],
    });
    const fixture = TestBed.createComponent(RulesHost);
    await fixture.whenStable();
    return { fixture, store, commandCalls };
  }

  it('dispatches auto/off immediately, opens explicit manual picker without auto-pinning, and uses mr-select', async () => {
    const now = Date.now();
    const { fixture, store, commandCalls } = await setupRules({
      viewerId: HOST_ID,
      curatorMode: 'off',
      leases: [{ role: 'curator', memberId: AGENT_A, epoch: 1, at: now, until: now + 60_000 }],
      optIns: [{ role: 'curator', memberId: AGENT_A, optedIn: true, updatedBy: GUEST_ID, at: now }],
    });

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('.mr-curator-control__option') as NodeListOf<HTMLButtonElement>
    );
    expect(buttons).toHaveLength(3);

    // Switch to auto
    buttons[1].click();
    await fixture.whenStable();
    expect(commandCalls).toHaveLength(1);
    expect(commandCalls.at(-1)).toEqual({
      action: 'settings',
      payload: { curator: { mode: 'auto' } },
    });

    // Reflect auto mode in store and verify status shows active holder + opted-in count
    store.applyStatus(2, {
      settings: { ...DEFAULT_ROOM_SETTINGS, curator: { mode: 'auto' } },
    });
    await fixture.whenStable();
    const statusText = (fixture.nativeElement.querySelector('.mr-curator-control__status') as HTMLElement).textContent;
    expect(statusText).toContain('CuratorBot');
    expect(statusText).toContain('1 opted in');

    // Clicking Manual opens mr-select without auto-pinning or calling updateSettings yet
    buttons[2].click();
    await fixture.whenStable();
    expect(commandCalls).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('mr-curator-control mr-select')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('select')).toBeNull();

    // Explicitly picking an agent dispatches manual setting
    const selectDebug = fixture.debugElement.query(By.css('mr-curator-control')).query(By.directive(Select));
    (selectDebug.componentInstance as Select).value.set(AGENT_A);
    await fixture.whenStable();
    expect(commandCalls).toHaveLength(2);
    expect(commandCalls.at(-1)).toEqual({
      action: 'settings',
      payload: { curator: { mode: 'manual', memberId: AGENT_A } },
    });

    // Reflect manual mode then switch back to off
    store.applyStatus(3, {
      settings: { ...DEFAULT_ROOM_SETTINGS, curator: { mode: 'manual', memberId: AGENT_A } },
    });
    await fixture.whenStable();
    buttons[0].click();
    await fixture.whenStable();
    expect(commandCalls.at(-1)).toEqual({
      action: 'settings',
      payload: { curator: { mode: 'off' } },
    });
  });

  it('keeps server mode and resets draft manual state when updateSettings is refused', async () => {
    const { fixture, commandCalls } = await setupRules({
      viewerId: HOST_ID,
      curatorMode: 'off',
      shouldFail: () => true,
    });

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('.mr-curator-control__option') as NodeListOf<HTMLButtonElement>
    );
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');

    // Attempt auto -> rejected by server -> stays checked on 'off'
    buttons[1].click();
    await fixture.whenStable();
    expect(commandCalls).toHaveLength(1);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('false');

    // Attempt manual pick -> rejected by server -> closes draft picker and stays on 'off'
    buttons[2].click();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('mr-curator-control mr-select')).not.toBeNull();
    const selectDebug = fixture.debugElement.query(By.css('mr-curator-control')).query(By.directive(Select));
    (selectDebug.componentInstance as Select).value.set(AGENT_B);
    await fixture.whenStable();
    expect(commandCalls).toHaveLength(2);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(fixture.nativeElement.querySelector('mr-curator-control mr-select')).toBeNull();
  });

  it('shows inline no-agents hint when clicking Manual with zero agents in the room', async () => {
    const { fixture, commandCalls } = await setupRules({
      viewerId: HOST_ID,
      members: [MEMBERS[0], MEMBERS[1]],
      curatorMode: 'off',
    });

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('.mr-curator-control__option') as NodeListOf<HTMLButtonElement>
    );
    expect(buttons[2].disabled).toBe(false);
    buttons[2].click();
    await fixture.whenStable();
    expect(commandCalls).toHaveLength(0);
    expect(fixture.nativeElement.querySelector('mr-curator-control mr-select')).toBeNull();
    const statusText = (fixture.nativeElement.querySelector('.mr-curator-control__status') as HTMLElement).textContent;
    expect(statusText).toContain('Connect an agent');
  });

  it('appends a concise Curator summary line for non-hosts', async () => {
    const now = Date.now();
    const { fixture } = await setupRules({
      viewerId: GUEST_ID,
      curatorMode: 'auto',
      leases: [{ role: 'curator', memberId: AGENT_A, epoch: 1, at: now, until: now + 60_000 }],
    });

    const summaryItems = Array.from(
      fixture.nativeElement.querySelectorAll('.mr-rules-tab__summary li') as NodeListOf<HTMLLIElement>
    ).map(li => li.textContent?.trim());
    expect(summaryItems.some(line => line?.includes('CuratorBot'))).toBe(true);
  });
});

describe('AgentRow Curator badge and opt-in permissions', () => {
  async function setupAgentRow() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pane']);
    const fixture = TestBed.createComponent(AgentRowHost);
    await fixture.whenStable();
    return fixture;
  }

  it('renders Curator badge chip and enforces operator-only opt-in, host opt-out, and agent self opt-out', async () => {
    const fixture = await setupAgentRow();
    const host = fixture.componentInstance;

    // Badge hidden when not curator, shown when active curator
    expect(fixture.nativeElement.querySelector('.mr-agent-row__badge.is-curator')).toBeNull();
    host.isCurator.set(true);
    await fixture.whenStable();
    const badge = fixture.nativeElement.querySelector('.mr-agent-row__badge.is-curator') as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent?.trim()).toBe('Curator');

    const agentRowDebug = fixture.debugElement.children[0].componentInstance as {
      menuActions: () => readonly { id: string; label: string }[];
      onMenuChose: (id: string) => void;
    };

    // Operator (GUEST_ID operates AGENT_A) can opt IN
    host.self.set(MEMBERS[1]);
    host.curatorOptedIn.set(false);
    await fixture.whenStable();
    expect(agentRowDebug.menuActions().some(a => a.id === 'curator-opt-in' && a.label === 'Opt in as Curator')).toBe(
      true
    );
    agentRowDebug.onMenuChose('curator-opt-in');
    expect(host.toggles.at(-1)).toEqual({ member: MEMBERS[2], optedIn: true });

    // Operator can opt OUT when already opted in
    host.curatorOptedIn.set(true);
    await fixture.whenStable();
    expect(agentRowDebug.menuActions().some(a => a.id === 'curator-opt-in' && a.label === 'Opt out of Curator')).toBe(
      true
    );
    agentRowDebug.onMenuChose('curator-opt-in');
    expect(host.toggles.at(-1)).toEqual({ member: MEMBERS[2], optedIn: false });

    // Host (HOST_ID, NOT operator of AGENT_A) can NEVER opt IN another person's agent
    host.self.set(MEMBERS[0]);
    host.curatorOptedIn.set(false);
    await fixture.whenStable();
    expect(agentRowDebug.menuActions().some(a => a.id === 'curator-opt-in' || a.id === 'curator-opt-out')).toBe(false);

    // Host (NOT operator) CAN opt OUT another person's opted-in agent
    host.curatorOptedIn.set(true);
    await fixture.whenStable();
    const hostActions = agentRowDebug.menuActions();
    expect(hostActions.some(a => a.id === 'curator-opt-out' && a.label === 'Opt out of Curator')).toBe(true);
    expect(hostActions.some(a => a.id === 'curator-opt-in')).toBe(false);
    agentRowDebug.onMenuChose('curator-opt-out');
    expect(host.toggles.at(-1)).toEqual({ member: MEMBERS[2], optedIn: false });

    // Agent itself (self === AGENT_A) cannot opt IN, but CAN opt ITSELF OUT when opted in
    host.self.set(MEMBERS[2]);
    host.curatorOptedIn.set(false);
    await fixture.whenStable();
    expect(agentRowDebug.menuActions().some(a => a.id === 'curator-opt-in' || a.id === 'curator-opt-out')).toBe(false);

    host.curatorOptedIn.set(true);
    await fixture.whenStable();
    expect(agentRowDebug.menuActions().some(a => a.id === 'curator-opt-out' && a.label === 'Opt out of Curator')).toBe(
      true
    );
    agentRowDebug.onMenuChose('curator-opt-out');
    expect(host.toggles.at(-1)).toEqual({ member: MEMBERS[2], optedIn: false });
  });
});
