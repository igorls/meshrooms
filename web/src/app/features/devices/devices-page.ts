import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { errorCodeOf } from '@domain/browser/errors';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { DevicesStore, type MachineHello } from '../../state/devices/devices-store';
import { LocalAgentsStore } from '../../state/local/local-agents-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { DialogService } from '../../ui/dialog/dialog';
import { EmptyState } from '../../ui/empty-state/empty-state';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { Steps, type StepItem } from '../../ui/steps/steps';
import { DeviceCard } from './device-card';
import { DevicesCopy } from './devices-copy';
import { DevicesMesh, type MeshConnection, type MeshMachine } from './devices-mesh';
import {
  buildRoomsBySessionMap,
  type DeviceCardView,
  type EnrolDialogData,
  type HarnessId,
  type HermesBindRequest,
  type HermesControlRequest,
  type MachineFilter,
  type SelectedSessionTarget,
  type SessionPaneContext,
} from './devices.model';
import { EnrolDialog } from './enrol-dialog';
import { MachineRow } from './machine-row';
import { SessionPane } from './session-pane';
import { RoomsShell } from '../shell/shell';

const REMOTE_HARNESS_IDS: readonly HarnessId[] = ['claude', 'codex', 'hermes', 'agy'];

/**
 * The page is one screen at a time, read from the address: the list of machines, one machine, or one of its sessions.
 * A machine the address names but this browser has not linked falls back to the list.
 */
type DevicesView =
  | { readonly level: 'list' }
  | { readonly level: 'machine'; readonly card: DeviceCardView }
  | { readonly level: 'session'; readonly card: DeviceCardView };

function lookup<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

@Component({
  selector: 'mr-devices-page',
  imports: [
    Button,
    RoomsShell,
    DeviceCard,
    DevicesMesh,
    EmptyState,
    Icon,
    MachineRow,
    Notice,
    Select,
    SessionPane,
    Steps,
  ],
  providers: [DevicesCopy],
  templateUrl: './devices-page.html',
  styleUrl: './devices-page.css',
})
export class DevicesPage implements OnInit {
  private readonly plane = inject(DATA_PLANE);
  private readonly devicesStore = inject(DevicesStore);
  private readonly localAgentsStore = inject(LocalAgentsStore);
  private readonly rooms = inject(RoomsStore);
  private readonly dialogs = inject(DialogService);
  private readonly devicesCopy = inject(DevicesCopy);
  private readonly router = inject(Router, { optional: true });
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly tabTitle = inject(TabTitle, { optional: true });
  protected readonly loadFailure = inject(LoadFailure, { optional: true });

  readonly machine = input<string | null>(null);
  readonly session = input<string | null>(null);

  protected readonly t = this.devicesCopy.text;
  protected readonly common = this.devicesCopy.common;

  protected readonly filter = signal<MachineFilter>('all');
  protected readonly selectedHarnessByMachine = signal<Readonly<Record<string, HarnessId>>>({});
  protected readonly selectedTarget = signal<SelectedSessionTarget | null>(null);
  protected readonly sendingPrompt = signal(false);
  protected readonly cancellingTurnId = signal<string | null>(null);
  protected readonly pageError = signal<string | null>(null);
  protected readonly pageNotice = signal<string | null>(null);
  /** The machine under the pointer (or holding focus) in the list: its line in the mesh answers. */
  protected readonly hoveredMachine = signal<string | null>(null);
  /**
   * The machine and the session last opened. Their rows hold the view transition's names, so a name travels from its
   * row to the next screen's heading, and back to the same row on the way out.
   */
  protected readonly morphMachine = signal<string | null>(null);
  protected readonly morphKey = signal<string | null>(null);

  private readonly probedMachines = new Set<string>();
  private readonly loadedTurnsKeys = new Set<string>();

  protected readonly supported = this.devicesStore.supported;
  /** The desktop app's page: this computer is the controller. */
  protected readonly onApp = this.devicesStore.viaDevice;
  protected readonly connectionState = this.devicesStore.connectionState;
  protected readonly machines = this.devicesStore.machines;
  protected readonly peers = this.devicesStore.peers;
  protected readonly offers = this.devicesStore.offers;
  protected readonly busy = this.devicesStore.busy;

  protected readonly roomsBySession = computed(() =>
    buildRoomsBySessionMap(this.localAgentsStore.agents())
  );

  protected readonly unlinkedOffers = computed(() => {
    const enrolledIds = new Set(this.machines().map(m => m.device));
    return this.offers().filter(id => !enrolledIds.has(id));
  });

  protected readonly filterOptions = computed<readonly SelectOption<MachineFilter>[]>(() => {
    const p = this.t().page;
    return [
      { value: 'all', label: p.filterAll },
      { value: 'online', label: p.filterOnline },
      { value: 'trusted', label: p.filterTrusted },
    ];
  });

  protected readonly connectionLabel = computed(() => {
    const conn = this.t().page.connection;
    if (!this.supported()) return conn.unsupported;
    switch (this.connectionState()) {
      case 'ready':
        return conn.ready;
      case 'connecting':
        return conn.connecting;
      case 'closed':
        return conn.closed;
    }
  });

  protected readonly meshConnection = computed<MeshConnection>(() => {
    if (!this.supported()) return 'closed';
    return this.connectionState();
  });

  /** Machines with a remote turn still running, by device. */
  private readonly workingMachines = computed(() => {
    const working = new Set<string>();
    for (const list of Object.values(this.devicesStore.turns())) {
      for (const turn of list) {
        if (turn.status === 'running') working.add(turn.machineDevice);
      }
    }
    return working;
  });

  protected readonly meshMachines = computed<readonly MeshMachine[]>(() => {
    const selected = this.selectedTarget()?.machineDevice;
    const working = this.workingMachines();
    return this.allMachineCards().map(card => ({
      id: card.record.device,
      name: card.record.name || card.record.device,
      online: card.online,
      selected: card.record.device === selected,
      working: working.has(card.record.device),
    }));
  });

  protected readonly allMachineCards = computed<readonly DeviceCardView[]>(() => {
    const peersById = new Map(this.peers().map(p => [p.device, p]));
    const hellos = this.devicesStore.hellos();
    const sessionsMap = this.devicesStore.sessions();
    const hermesMap = this.devicesStore.hermesAgents();
    const harnessOverrides = this.selectedHarnessByMachine();

    return this.machines().map(record => {
      const peer = peersById.get(record.device);
      const hello = lookup(hellos, record.device);
      const online = peer?.online ?? false;
      const selectedHarness = this.pickHarnessForMachine(record.device, hello, harnessOverrides);
      const sessionListing = selectedHarness
        ? lookup(sessionsMap, `${record.device}:${selectedHarness}`)
        : undefined;
      const hermesAgents = lookup(hermesMap, record.device);
      return {
        record,
        peer,
        hello,
        online,
        lastSeen: peer?.lastSeen,
        trusted: hello?.trusted ?? false,
        policyEnabled: hello?.policy.enabled ?? false,
        selectedHarness,
        sessionListing,
        ...(hermesAgents !== undefined ? { hermesAgents } : {}),
      };
    });
  });

  protected readonly filteredMachineCards = computed<readonly DeviceCardView[]>(() => {
    const activeFilter = this.filter();
    const cards = this.allMachineCards();
    if (activeFilter === 'online') return cards.filter(c => c.online);
    if (activeFilter === 'trusted') return cards.filter(c => c.trusted);
    return cards;
  });

  protected readonly machinesCountLabel = computed(() =>
    this.devicesCopy.plural(this.t().machines.count, this.machines().length)
  );

  protected readonly view = computed<DevicesView>(() => {
    const machineId = this.machine();
    const card = machineId ? this.allMachineCards().find(c => c.record.device === machineId) : undefined;
    if (!card) return { level: 'list' };
    return this.session() ? { level: 'session', card } : { level: 'machine', card };
  });

  protected readonly firstRunSteps = computed<readonly StepItem[]>(() => {
    const steps = this.t().machines.firstRun;
    return [steps.open, steps.link, steps.compare].map(label => ({ status: 'todo', label }));
  });

  protected readonly sessionPaneContext = computed<SessionPaneContext | null>(() => {
    const target = this.selectedTarget();
    if (!target) return null;
    const card = this.allMachineCards().find(c => c.record.device === target.machineDevice);
    if (!card) return null;

    const sessionsMap = this.devicesStore.sessions();
    const listing = lookup(sessionsMap, `${target.machineDevice}:${target.harness}`);
    const session = listing?.sessions.find(s => s.id === target.sessionId);
    const harnessInfo = card.hello?.harnesses.find(h => h.harness === target.harness);
    const harnessLabel = harnessInfo?.label ?? target.harness;

    const turnKey = `${target.machineDevice}:${target.harness}:${target.sessionId}`;
    const turns = this.devicesStore.turns()[turnKey] ?? [];
    const harnessAllowed =
      !!card.hello?.policy.enabled && card.hello.policy.harnesses.includes(target.harness);

    return {
      machineDevice: target.machineDevice,
      machineName: card.record.name || card.record.device,
      online: card.online,
      trusted: card.trusted,
      policyEnabled: card.policyEnabled,
      harnessAllowed,
      harness: target.harness,
      harnessLabel,
      session,
      sessionId: target.sessionId,
      roomsServed: this.roomsBySession().get(`${target.harness}:${target.sessionId}`) ?? [],
      turns,
    };
  });

  constructor() {
    effect(() => {
      const title = this.t().page.title;
      if (typeof title === 'string' && title) {
        this.tabTitle?.setBaseTitle(title);
      }
    });

    effect(() => {
      const machineId = this.machine();
      const sessionId = this.session();
      if (!machineId || !sessionId) {
        untracked(() => {
          this.selectedTarget.set(null);
        });
        return;
      }

      const sessionsMap = this.devicesStore.sessions();
      const hellos = this.devicesStore.hellos();
      const overrides = this.selectedHarnessByMachine();
      let resolvedHarness: HarnessId | null = null;

      for (const h of REMOTE_HARNESS_IDS) {
        const listing = lookup(sessionsMap, `${machineId}:${h}`);
        if (listing?.sessions.some(s => s.id === sessionId)) {
          resolvedHarness = h;
          break;
        }
      }

      if (!resolvedHarness) {
        resolvedHarness = this.pickHarnessForMachine(machineId, lookup(hellos, machineId), overrides);
      }

      if (!resolvedHarness) return;
      const targetHarness = resolvedHarness;

      untracked(() => {
        const current = this.selectedTarget();
        if (
          current?.machineDevice !== machineId ||
          current.harness !== targetHarness ||
          current.sessionId !== sessionId
        ) {
          this.selectedTarget.set({
            kind: 'remote',
            machineDevice: machineId,
            harness: targetHarness,
            sessionId,
          });
          this.selectedHarnessByMachine.update(prev => ({
            ...prev,
            [machineId]: targetHarness,
          }));
        }
        const turnKey = `${machineId}:${targetHarness}:${sessionId}`;
        if (!this.loadedTurnsKeys.has(turnKey)) {
          this.loadedTurnsKeys.add(turnKey);
          void this.devicesStore.loadSessionTurns(machineId, targetHarness, sessionId);
        }
      });
    });

    effect(() => {
      const peersList = this.peers();
      const machinesList = this.machines();
      const hellos = this.devicesStore.hellos();
      if (this.connectionState() !== 'ready') return;

      untracked(() => {
        for (const m of machinesList) {
          const online = peersList.some(p => p.device === m.device && p.online);
          const hasHello = Object.prototype.hasOwnProperty.call(hellos, m.device);
          if (online && !hasHello && !this.probedMachines.has(m.device)) {
            this.probedMachines.add(m.device);
            void this.refreshMachineData(m.device);
          }
        }
      });
    });
  }

  ngOnInit(): void {
    this.rooms.setOpenRoom(null, false);
    if (typeof this.plane.start === 'function') {
      void this.rooms.ensureStarted().catch(() => undefined);
    }
    if (this.supported()) {
      // An app that can't do this (an older daemon under a newer page) says so on the page, not in the console.
      void this.initControl().catch((error: unknown) => {
        this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
      });
    }
  }

  protected reloadPage(): void {
    this.loadFailure?.reload();
  }

  /** Back to the rooms: the desktop app's window has no Back of its own. */
  protected close(): void {
    void this.router?.navigateByUrl('/rooms');
  }

  protected onFilterChange(next: MachineFilter | null): void {
    if (!next) return;
    this.filter.set(next);
  }

  protected async openEnrolDialog(offerDeviceId?: string): Promise<void> {
    if (this.supported() && this.connectionState() === 'closed') {
      // The dialog says what went wrong itself, when its link can't be made.
      await this.connectControlSocket().catch(() => undefined);
    }
    const data: EnrolDialogData = offerDeviceId ? { offerDeviceId } : {};
    const ref = this.dialogs.open<EnrolDialog, EnrolDialogData>(EnrolDialog, {
      data,
      size: 'invite',
      presentation: 'sheet-compact',
      labelledBy: 'mr-enrol-title',
      describedBy: 'mr-enrol-desc',
    });
    await ref.afterClosed();
  }

  protected async refreshAll(): Promise<void> {
    this.pageError.set(null);
    if (!this.supported()) return;
    try {
      await this.devicesStore.loadMachines();
      if (this.connectionState() === 'closed') {
        await this.connectControlSocket();
      }
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
      return;
    }
    const onlinePeers = new Set(this.peers().filter(p => p.online).map(p => p.device));
    for (const m of this.machines()) {
      if (onlinePeers.has(m.device)) {
        await this.refreshMachineData(m.device);
      }
    }
  }

  protected async refreshMachineData(machineDevice: string): Promise<void> {
    this.pageError.set(null);
    try {
      const hello = await this.devicesStore.fetchHello(machineDevice);
      const harness = this.pickHarnessForMachine(
        machineDevice,
        hello ?? undefined,
        this.selectedHarnessByMachine()
      );
      if (harness) {
        this.selectedHarnessByMachine.update(prev => ({ ...prev, [machineDevice]: harness }));
        await this.devicesStore.fetchSessions(machineDevice, harness);
        if (harness === 'hermes' && hello?.capabilities.includes('hermes-bind') && hello.trusted && hello.policy.enabled && hello.policy.harnesses.includes('hermes')) {
          await this.devicesStore.fetchHermesAgents(machineDevice);
        }
      }
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
    }
  }

  protected async onSelectMachineHarness(event: {
    readonly machineDevice: string;
    readonly harness: HarnessId;
  }): Promise<void> {
    this.selectedHarnessByMachine.update(prev => ({
      ...prev,
      [event.machineDevice]: event.harness,
    }));
    const card = this.allMachineCards().find(c => c.record.device === event.machineDevice);
    if (card?.online) {
      try {
        await this.devicesStore.fetchSessions(event.machineDevice, event.harness);
        if (event.harness === 'hermes' && card.hello?.capabilities.includes('hermes-bind') && card.trusted && card.policyEnabled && card.hello.policy.harnesses.includes('hermes')) {
          await this.devicesStore.fetchHermesAgents(event.machineDevice);
        }
      } catch (error) {
        this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
      }
    }
  }

  protected async onRefreshHermes(machineDevice: string): Promise<void> {
    this.pageError.set(null);
    this.pageNotice.set(null);
    try {
      await Promise.all([
        this.devicesStore.fetchSessions(machineDevice, 'hermes'),
        this.devicesStore.fetchHermesAgents(machineDevice),
      ]);
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
    }
  }

  protected async onBindHermes(event: {
    readonly machineDevice: string;
    readonly request: HermesBindRequest;
  }): Promise<void> {
    this.pageError.set(null);
    this.pageNotice.set(null);
    try {
      await this.devicesStore.requestHermesBind(event.machineDevice, event.request);
      const machine = this.machines().find(m => m.device === event.machineDevice);
      const name = machine?.name || event.machineDevice;
      this.pageNotice.set(
        this.devicesCopy.format(this.t().hermesAutoBind.approvalRequestedNotice, { machine: name })
      );
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
    }
  }

  protected async onControlHermes(event: {
    readonly machineDevice: string;
    readonly request: HermesControlRequest;
  }): Promise<void> {
    this.pageError.set(null);
    this.pageNotice.set(null);
    try {
      await this.devicesStore.controlHermesAgent(event.machineDevice, event.request);
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
    }
  }

  protected openMachine(machineDevice: string): void {
    this.morphMachine.set(machineDevice);
    this.go({ machine: machineDevice, session: null });
  }

  protected backToList(): void {
    this.go({ machine: null, session: null });
  }

  protected backToMachine(): void {
    this.go({ session: null });
  }

  protected async onOpenSession(event: {
    readonly machineDevice: string;
    readonly harness: HarnessId;
    readonly sessionId: string;
  }): Promise<void> {
    const turnKey = `${event.machineDevice}:${event.harness}:${event.sessionId}`;
    this.morphMachine.set(event.machineDevice);
    this.morphKey.set(turnKey);
    this.selectedTarget.set({
      kind: 'remote',
      machineDevice: event.machineDevice,
      harness: event.harness,
      sessionId: event.sessionId,
    });
    this.go({ machine: event.machineDevice, session: event.sessionId });
    this.loadedTurnsKeys.add(turnKey);
    await this.devicesStore.loadSessionTurns(event.machineDevice, event.harness, event.sessionId);
  }

  protected async onRevokeMachine(deviceId: string): Promise<void> {
    const machine = this.machines().find(m => m.device === deviceId);
    const name = machine?.name || deviceId;
    const copy = this.t().machines;
    const ok = await this.dialogs.confirm({
      title: copy.revokeConfirmTitle,
      message: this.devicesCopy.format(copy.revokeConfirmMessage, { name }),
      confirmLabel: copy.revokeConfirmAction,
      cancelLabel: this.devicesCopy.common().actions.cancel,
      tone: 'danger',
    });
    if (!ok) return;
    await this.devicesStore.removeMachine(deviceId);
    if (this.machine() === deviceId) this.backToList();
  }

  protected async onSendPrompt(text: string): Promise<void> {
    const target = this.selectedTarget();
    if (!target) return;
    this.sendingPrompt.set(true);
    this.pageError.set(null);
    try {
      await this.devicesStore.sendPrompt(
        target.machineDevice,
        target.harness,
        target.sessionId,
        text
      );
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().sessionPane.errorFallback));
    } finally {
      this.sendingPrompt.set(false);
    }
  }

  protected async onCancelTurn(turnId: string): Promise<void> {
    const target = this.selectedTarget();
    if (!target) return;
    this.cancellingTurnId.set(turnId);
    try {
      await this.devicesStore.cancelTurn(target.machineDevice, turnId);
    } catch (error) {
      this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
    } finally {
      this.cancellingTurnId.set(null);
    }
  }

  /** Moves between the page's screens by the address, so Back and a shared link both land where they should. */
  private go(queryParams: { readonly machine?: string | null; readonly session?: string | null }): void {
    if (!this.router || !this.route) return;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
    });
  }

  private async initControl(): Promise<void> {
    // The desktop app's page only reads what its person device has: at once, and at no cost to the service.
    if (this.devicesStore.viaDevice()) {
      await this.connectControlSocket();
      return;
    }
    const list = await this.devicesStore.loadMachines();
    let controlEnabled = false;
    try {
      const health = (await this.plane.health()) as { readonly controlEnabled?: boolean };
      controlEnabled = health.controlEnabled === true;
    } catch {
      controlEnabled = false;
    }
    if ((list.length > 0 || controlEnabled) && this.connectionState() === 'closed') {
      await this.connectControlSocket();
    }
  }

  private async connectControlSocket(): Promise<void> {
    if (this.devicesStore.viaDevice()) {
      // The person device holds the socket, to its own service.
      await this.devicesStore.connect('', this.devicesStore.serviceOrigin());
      return;
    }
    if (typeof location === 'undefined') return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/api/control/v1`;
    await this.devicesStore.connect(wsUrl, location.origin);
  }

  private pickHarnessForMachine(
    machineDevice: string,
    hello: MachineHello | undefined,
    overrides: Readonly<Record<string, HarnessId>>
  ): HarnessId | null {
    const explicit = lookup(overrides, machineDevice);
    if (explicit) return explicit;
    if (hello) {
      const allowed = hello.policy.harnesses.find(h =>
        hello.harnesses.some(info => info.harness === h && info.detected)
      );
      if (allowed) return allowed;
      const detected = hello.harnesses.find(h => h.detected);
      if (detected) return detected.harness;
      if (hello.harnesses.length > 0) return hello.harnesses[0].harness;
    }
    return 'claude';
  }

  private resolveError(error: unknown, fallback: string): string {
    const code = errorCodeOf(error);
    if (code) {
      const mapped = this.devicesCopy.errorMessage(code, '');
      if (mapped) return mapped;
    }
    if (error instanceof Error && error.message) return error.message;
    return fallback;
  }
}
