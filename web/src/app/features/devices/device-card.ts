import { Component, computed, inject, input, output } from '@angular/core';
import { Button } from '../../ui/button/button';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Icon } from '../../ui/icon/icon';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { DevicesCopy } from './devices-copy';
import { HermesAutoBind } from './hermes-auto-bind';
import { MachineSetup, type SetupStep } from './machine-setup';
import {
  machineStateOf,
  type DeviceCardView,
  type HarnessId,
  type HarnessSession,
  type HermesBindRequest,
  type HermesControlRequest,
  type SessionRoomLink,
} from './devices.model';

const DEFAULT_HARNESS_OPTIONS: readonly { readonly harness: HarnessId; readonly label: string }[] = [
  { harness: 'claude', label: 'Claude Code' },
  { harness: 'codex', label: 'Codex' },
  { harness: 'hermes', label: 'Hermes' },
  { harness: 'agy', label: 'Antigravity' },
];

interface HarnessChoice {
  readonly value: HarnessId;
  readonly label: string;
  /** Whether the machine found this harness installed; null until the machine has answered. */
  readonly detected: boolean | null;
  readonly selected: boolean;
}

interface SessionRowView {
  readonly session: HarnessSession;
  readonly key: string;
  readonly activeAtMs: number | null;
  readonly rooms: readonly SessionRoomLink[];
}

/**
 * One machine's screen. Until the machine is ready it shows the setup steps and nothing else, the blocking one spelled
 * out; once ready, the agent apps to choose from and that app's sessions. Its ID and the way out sit in a fold.
 */
@Component({
  selector: 'mr-device-card',
  imports: [Button, Disclosure, HermesAutoBind, Icon, MachineSetup, TimeAgo],
  templateUrl: './device-card.html',
  styleUrl: './device-card.css',
})
export class DeviceCard {
  private readonly devicesCopy = inject(DevicesCopy);

  readonly machine = input.required<DeviceCardView>();
  readonly roomsBySession = input<ReadonlyMap<string, readonly SessionRoomLink[]>>(new Map());
  readonly busy = input<boolean>(false);
  /** The session row whose title travels to the session's screen (and back). */
  readonly morphKey = input<string | null>(null);

  readonly selectHarness = output<{ readonly machineDevice: string; readonly harness: HarnessId }>();
  readonly openSession = output<{
    readonly machineDevice: string;
    readonly harness: HarnessId;
    readonly sessionId: string;
  }>();
  readonly refreshMachine = output<string>();
  readonly revokeMachine = output<string>();
  readonly refreshHermes = output<string>();
  readonly bindHermes = output<{ readonly machineDevice: string; readonly request: HermesBindRequest }>();
  readonly controlHermes = output<{ readonly machineDevice: string; readonly request: HermesControlRequest }>();

  protected readonly t = this.devicesCopy.text;

  protected readonly initial = computed(() => {
    const m = this.machine();
    return (Array.from((m.record.name || m.record.device).trim())[0] ?? '?').toUpperCase();
  });

  protected readonly state = computed(() => machineStateOf(this.machine()));
  protected readonly headingId = computed(() => `mr-device-${this.machine().record.device}`);

  protected readonly phrase = computed(() => {
    const copy = this.t().machines;
    switch (this.state()) {
      case 'ready':
        return copy.state.ready;
      case 'checking':
        return copy.state.checking;
      case 'offline':
        return copy.offline;
      case 'needsApproval':
        return copy.untrusted;
      case 'remoteOff':
        return copy.policyOff;
    }
  });

  protected readonly setupTitle = computed(() => {
    const m = this.machine();
    return this.devicesCopy.format(this.t().machines.setup.title, { name: m.record.name || m.record.device });
  });

  /**
   * Linked, online, approved, remote control on: in the order they have to happen. Only the step that blocks carries
   * its instruction; the ones after it wait.
   */
  protected readonly setupSteps = computed<readonly SetupStep[]>(() => {
    const m = this.machine();
    const copy = this.t();
    const name = m.record.name || m.record.device;
    const steps: { readonly label: string; readonly done: boolean; readonly note: string }[] = [
      { label: copy.machines.setup.linked, done: true, note: '' },
      {
        label: copy.machines.setup.online,
        done: m.online,
        note: this.devicesCopy.format(copy.sessionPane.offlineNotice, { machine: name }),
      },
      {
        label: copy.machines.setup.approve,
        done: m.online && !!m.hello && m.trusted,
        note: this.devicesCopy.format(copy.sessionPane.untrustedNotice, { machine: name }),
      },
      {
        label: copy.machines.setup.remote,
        done: m.online && !!m.hello && m.trusted && m.policyEnabled,
        note: this.devicesCopy.format(copy.sessionPane.policyOffNotice, { machine: name }),
      },
    ];
    const blocking = steps.findIndex(step => !step.done);
    // Online but not heard from yet: nothing is asked of the person until the machine answers.
    const waiting = this.state() === 'checking';
    return steps.map((step, index) => {
      if (step.done) return { status: 'done', label: step.label };
      if (index === blocking && !waiting) return { status: 'now', label: step.label, note: step.note };
      return { status: 'todo', label: step.label };
    });
  });

  protected readonly radioName = computed(() => `mr-device-harness-${this.machine().record.device}`);

  protected readonly harnessChoices = computed<readonly HarnessChoice[]>(() => {
    const m = this.machine();
    const hello = m.hello;
    if (hello && hello.harnesses.length > 0) {
      return hello.harnesses.map(h => ({
        value: h.harness,
        label: h.label,
        detected: h.detected,
        selected: h.harness === m.selectedHarness,
      }));
    }
    return DEFAULT_HARNESS_OPTIONS.map(h => ({
      value: h.harness,
      label: h.label,
      detected: null,
      selected: h.harness === m.selectedHarness,
    }));
  });

  protected readonly activeHarnessInfo = computed(() => {
    const m = this.machine();
    if (!m.selectedHarness || !m.hello) return null;
    return m.hello.harnesses.find(h => h.harness === m.selectedHarness) ?? null;
  });

  protected readonly harnessAllowed = computed(() => {
    const m = this.machine();
    if (!m.selectedHarness || !m.hello) return false;
    return m.hello.policy.enabled && m.hello.policy.harnesses.includes(m.selectedHarness);
  });

  protected readonly showHermesAutoBind = computed(() => {
    const m = this.machine();
    if (m.selectedHarness !== 'hermes' || !m.hello) return false;
    return m.hello.capabilities.includes('hermes-bind') || m.hermesAgents !== undefined;
  });

  protected readonly sessionRows = computed<readonly SessionRowView[]>(() => {
    const m = this.machine();
    const harness = m.selectedHarness;
    const listing = m.sessionListing;
    if (!harness || !listing) return [];
    const roomMap = this.roomsBySession();
    return listing.sessions.map(session => {
      const parsedMs = session.lastActiveAt ? Date.parse(session.lastActiveAt) : Number.NaN;
      const key = `${m.record.device}:${harness}:${session.id}`;
      return {
        session,
        key,
        activeAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
        rooms: roomMap.get(`${harness}:${session.id}`) ?? [],
      };
    });
  });

  protected onHarnessPick(harness: HarnessId): void {
    if (harness === this.machine().selectedHarness) return;
    this.selectHarness.emit({
      machineDevice: this.machine().record.device,
      harness,
    });
  }

  protected onSessionOpen(sessionId: string): void {
    const m = this.machine();
    if (!m.selectedHarness) return;
    this.openSession.emit({
      machineDevice: m.record.device,
      harness: m.selectedHarness,
      sessionId,
    });
  }

  protected onRefresh(): void {
    this.refreshMachine.emit(this.machine().record.device);
  }

  protected onRevoke(): void {
    this.revokeMachine.emit(this.machine().record.device);
  }
}
