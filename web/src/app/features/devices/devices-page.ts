import { Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import type { CodexDelivery } from '@domain/browser/agent-app-listing';
import { errorCodeOf } from '@domain/browser/errors';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { DevicesStore, type MachineHello } from '../../state/devices/devices-store';
import { LocalAgentsStore } from '../../state/local/local-agents-store';
import { Button } from '../../ui/button/button';
import { DialogService } from '../../ui/dialog/dialog';
import { EmptyState } from '../../ui/empty-state/empty-state';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { StatusDot } from '../../ui/status-dot/status-dot';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { AgentAppCard } from './agent-app-card';
import { DeliveryReview } from './delivery-review';
import { DeviceCard } from './device-card';
import { DevicesCopy } from './devices-copy';
import {
  buildRoomsBySessionMap,
  type DeviceCardView,
  type EnrolDialogData,
  type HarnessId,
  type HarnessSession,
  type MachineFilter,
  type SelectedSessionTarget,
  type SessionPaneContext,
  type SessionRoomLink,
} from './devices.model';
import { EnrolDialog } from './enrol-dialog';
import { SessionPane } from './session-pane';

const REMOTE_HARNESS_IDS: readonly HarnessId[] = ['claude', 'codex', 'hermes', 'agy'];
const LOCAL_HARNESS_OPTIONS: readonly { readonly value: HarnessId; readonly label: string }[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'hermes', label: 'Hermes' },
  { value: 'agy', label: 'Antigravity' },
];

interface LocalSessionRow {
  readonly session: HarnessSession;
  readonly activeAtMs: number | null;
  readonly rooms: readonly SessionRoomLink[];
}

function lookup<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

@Component({
  selector: 'mr-devices-page',
  imports: [
    AgentAppCard,
    Button,
    DeliveryReview,
    DeviceCard,
    EmptyState,
    Icon,
    Notice,
    Select,
    SessionPane,
    StatusDot,
    TimeAgo,
  ],
  providers: [DevicesCopy],
  templateUrl: './devices-page.html',
  styleUrl: './devices-page.css',
})
export class DevicesPage implements OnInit {
  private readonly plane = inject(DATA_PLANE);
  private readonly devicesStore = inject(DevicesStore);
  private readonly localAgentsStore = inject(LocalAgentsStore);
  private readonly dialogs = inject(DialogService);
  private readonly devicesCopy = inject(DevicesCopy);
  private readonly router = inject(Router, { optional: true });
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly tabTitle = inject(TabTitle, { optional: true });
  protected readonly loadFailure = inject(LoadFailure, { optional: true });

  readonly machine = input<string | null>(null);
  readonly session = input<string | null>(null);

  protected readonly isLocal = this.plane.isLocal;
  protected readonly t = this.devicesCopy.text;
  protected readonly common = this.devicesCopy.common;

  protected readonly filter = signal<MachineFilter>('all');
  protected readonly selectedHarnessByMachine = signal<Readonly<Record<string, HarnessId>>>({});
  protected readonly selectedTarget = signal<SelectedSessionTarget | null>(null);
  protected readonly sendingPrompt = signal(false);
  protected readonly cancellingTurnId = signal<string | null>(null);
  protected readonly pageError = signal<string | null>(null);

  protected readonly localHarness = signal<HarnessId>('claude');
  protected readonly localNotice = signal<string | null>(null);
  protected readonly localProblem = signal<string | null>(null);
  protected readonly localBusy = signal(false);

  private readonly probedMachines = new Set<string>();
  private readonly loadedTurnsKeys = new Set<string>();

  protected readonly supported = this.devicesStore.supported;
  protected readonly connectionState = this.devicesStore.connectionState;
  protected readonly machines = this.devicesStore.machines;
  protected readonly peers = this.devicesStore.peers;
  protected readonly offers = this.devicesStore.offers;
  protected readonly busy = this.devicesStore.busy;

  protected readonly localAppsAvailable = computed(() => !!this.plane.agentApps);
  protected readonly localAppsListing = this.localAgentsStore.apps;
  protected readonly localHarnesses = this.localAgentsStore.harnesses;
  protected readonly localAgents = this.localAgentsStore.agents;

  protected readonly roomsBySession = computed(() =>
    buildRoomsBySessionMap(this.localAgents())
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

  protected readonly connectionDotState = computed(() => {
    if (!this.supported()) return 'offline' as const;
    switch (this.connectionState()) {
      case 'ready':
        return 'online' as const;
      case 'connecting':
        return 'working' as const;
      case 'closed':
        return 'offline' as const;
    }
  });

  protected readonly allMachineCards = computed<readonly DeviceCardView[]>(() => {
    const peersById = new Map(this.peers().map(p => [p.device, p]));
    const hellos = this.devicesStore.hellos();
    const sessionsMap = this.devicesStore.sessions();
    const harnessOverrides = this.selectedHarnessByMachine();

    return this.machines().map(record => {
      const peer = peersById.get(record.device);
      const hello = lookup(hellos, record.device);
      const online = peer?.online ?? false;
      const selectedHarness = this.pickHarnessForMachine(record.device, hello, harnessOverrides);
      const sessionListing = selectedHarness
        ? lookup(sessionsMap, `${record.device}:${selectedHarness}`)
        : undefined;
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

  protected readonly selectedSessionKey = computed(() => {
    const target = this.selectedTarget();
    return target ? `${target.machineDevice}:${target.harness}:${target.sessionId}` : null;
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
    const harnessLabel =
      harnessInfo?.label ??
      LOCAL_HARNESS_OPTIONS.find(h => h.value === target.harness)?.label ??
      target.harness;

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

  protected readonly localHarnessOptions = computed<readonly SelectOption<HarnessId>[]>(() => {
    const scanned = this.localHarnesses();
    if (scanned.length > 0) {
      return scanned
        .filter(s => s.harness !== 'exec')
        .map(s => ({ value: s.harness, label: s.label }));
    }
    return LOCAL_HARNESS_OPTIONS.map(h => ({ value: h.value, label: h.label }));
  });

  protected readonly localSessionListing = computed(
    () => this.localAgentsStore.sessions()[this.localHarness()] ?? null
  );

  protected readonly localSessionRows = computed<readonly LocalSessionRow[]>(() => {
    const listing = this.localSessionListing();
    if (!listing) return [];
    const harness = this.localHarness();
    const roomMap = this.roomsBySession();
    return listing.sessions.map(session => {
      const parsedMs = session.lastActiveAt ? Date.parse(session.lastActiveAt) : Number.NaN;
      return {
        session,
        activeAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
        rooms: roomMap.get(`${harness}:${session.id}`) ?? [],
      };
    });
  });

  protected readonly localStats = computed(() => {
    const listing = this.localAppsListing();
    const apps = listing?.apps ?? [];
    const deliveries = listing?.deliveries ?? [];
    const availableCount = apps.filter(a =>
      a.id === 'codex' && a.codexDelivery === 'desktop'
        ? !!a.desktop?.available
        : !!a.scan?.detected && a.id !== 'exec'
    ).length;
    const enabledCount = apps.filter(a => a.enabled).length;
    const uncertainCount = deliveries.filter(d => d.state === 'uncertain').length;
    const stats = this.t().localMachine.stats;
    return {
      available: this.devicesCopy.plural(stats.available, availableCount),
      enabled: this.devicesCopy.plural(stats.enabled, enabledCount),
      deliveries: this.devicesCopy.plural(stats.deliveriesToReview, uncertainCount),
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
      if (!machineId || !sessionId) return;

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
    if (this.supported()) {
      void this.initControl();
    }
    if (this.isLocal) {
      void this.initLocal();
    }
  }

  protected reloadPage(): void {
    this.loadFailure?.reload();
  }

  protected onFilterChange(next: MachineFilter | null): void {
    if (!next) return;
    this.filter.set(next);
  }

  protected async openEnrolDialog(offerDeviceId?: string): Promise<void> {
    if (this.supported() && this.connectionState() === 'closed') {
      await this.connectControlSocket();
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
    if (this.supported()) {
      await this.devicesStore.loadMachines();
      if (this.connectionState() === 'closed') {
        await this.connectControlSocket();
      }
      const onlinePeers = new Set(this.peers().filter(p => p.online).map(p => p.device));
      for (const m of this.machines()) {
        if (onlinePeers.has(m.device)) {
          await this.refreshMachineData(m.device);
        }
      }
    }
    if (this.isLocal) {
      await this.initLocal();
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
      } catch (error) {
        this.pageError.set(this.resolveError(error, this.t().errors['control-send-failed']));
      }
    }
  }

  protected async onOpenSession(event: {
    readonly machineDevice: string;
    readonly harness: HarnessId;
    readonly sessionId: string;
  }): Promise<void> {
    this.selectedTarget.set({
      kind: 'remote',
      machineDevice: event.machineDevice,
      harness: event.harness,
      sessionId: event.sessionId,
    });
    const turnKey = `${event.machineDevice}:${event.harness}:${event.sessionId}`;
    this.loadedTurnsKeys.add(turnKey);
    await this.devicesStore.loadSessionTurns(event.machineDevice, event.harness, event.sessionId);

    if (this.router && this.route) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {
          machine: event.machineDevice,
          session: event.sessionId,
        },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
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
    if (this.selectedTarget()?.machineDevice === deviceId) {
      this.selectedTarget.set(null);
    }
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

  protected async onLocalHarnessChange(harness: HarnessId | null): Promise<void> {
    if (!harness) return;
    this.localHarness.set(harness);
    await this.localAgentsStore.loadSessions(harness);
  }

  protected async refreshLocalApps(): Promise<void> {
    this.localBusy.set(true);
    this.localProblem.set(null);
    try {
      await Promise.all([
        this.localAgentsStore.refresh(true),
        this.localAgentsStore.refreshHarnesses(),
        this.localAgentsStore.refreshApps(),
        this.localAgentsStore.loadSessions(this.localHarness()),
      ]);
      const storeErr = this.localAgentsStore.error();
      if (storeErr) {
        this.localProblem.set(this.resolveError(storeErr, this.t().localMachine.appsUnavailable));
      }
    } finally {
      this.localBusy.set(false);
    }
  }

  protected async onConfigureApp(event: {
    readonly id: HarnessId;
    readonly enabled: boolean;
    readonly codexDelivery?: CodexDelivery;
  }): Promise<void> {
    this.localBusy.set(true);
    this.localNotice.set(null);
    this.localProblem.set(null);
    try {
      await this.localAgentsStore.configureApp(event.id, {
        enabled: event.enabled,
        ...(event.codexDelivery !== undefined ? { codexDelivery: event.codexDelivery } : {}),
      });
      const storeErr = this.localAgentsStore.error();
      if (storeErr) {
        this.localProblem.set(this.resolveError(storeErr, this.t().localMachine.appsUnavailable));
      } else {
        this.localNotice.set(this.t().localMachine.savedNotice);
      }
    } finally {
      this.localBusy.set(false);
    }
  }

  protected async onResolveDelivery(event: {
    readonly id: string;
    readonly action: 'received' | 'retry';
  }): Promise<void> {
    this.localBusy.set(true);
    this.localNotice.set(null);
    this.localProblem.set(null);
    try {
      await this.localAgentsStore.resolveDelivery(event.id, event.action);
      const storeErr = this.localAgentsStore.error();
      if (storeErr) {
        this.localProblem.set(this.resolveError(storeErr, this.t().localMachine.appsUnavailable));
      } else {
        this.localNotice.set(this.t().localMachine.deliveryResolvedNotice);
      }
    } finally {
      this.localBusy.set(false);
    }
  }

  private async initControl(): Promise<void> {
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
    if (typeof location === 'undefined') return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/api/control/v1`;
    await this.devicesStore.connect(wsUrl, location.origin);
  }

  private async initLocal(): Promise<void> {
    await Promise.all([
      this.localAgentsStore.refresh(true),
      this.localAgentsStore.refreshHarnesses(),
      this.localAgentsStore.refreshApps(),
    ]);
    const storeErr = this.localAgentsStore.error();
    if (storeErr) {
      this.localProblem.set(this.resolveError(storeErr, this.t().localMachine.appsUnavailable));
    }
    const detected = this.localHarnesses().find(h => h.detected && h.harness !== 'exec');
    if (detected) {
      this.localHarness.set(detected.harness);
    }
    await this.localAgentsStore.loadSessions(this.localHarness());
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
