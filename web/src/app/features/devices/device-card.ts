import { Component, computed, inject, input, output } from '@angular/core';
import { Button } from '../../ui/button/button';
import { EmptyState } from '../../ui/empty-state/empty-state';
import { Icon } from '../../ui/icon/icon';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { StatusDot } from '../../ui/status-dot/status-dot';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { DevicesCopy } from './devices-copy';
import type { DeviceCardView, HarnessId, HarnessSession, SessionRoomLink } from './devices.model';

const DEFAULT_HARNESS_OPTIONS: readonly { readonly harness: HarnessId; readonly label: string }[] = [
  { harness: 'claude', label: 'Claude Code' },
  { harness: 'codex', label: 'Codex' },
  { harness: 'hermes', label: 'Hermes' },
  { harness: 'agy', label: 'Antigravity' },
];

interface SessionRowView {
  readonly session: HarnessSession;
  readonly key: string;
  readonly activeAtMs: number | null;
  readonly rooms: readonly SessionRoomLink[];
  readonly selected: boolean;
}

@Component({
  selector: 'mr-device-card',
  imports: [Button, EmptyState, Icon, Select, StatusDot, TimeAgo],
  templateUrl: './device-card.html',
  styleUrl: './device-card.css',
})
export class DeviceCard {
  private readonly devicesCopy = inject(DevicesCopy);

  readonly machine = input.required<DeviceCardView>();
  readonly selectedSessionKey = input<string | null>(null);
  readonly roomsBySession = input<ReadonlyMap<string, readonly SessionRoomLink[]>>(new Map());
  readonly busy = input<boolean>(false);

  readonly selectHarness = output<{ readonly machineDevice: string; readonly harness: HarnessId }>();
  readonly openSession = output<{
    readonly machineDevice: string;
    readonly harness: HarnessId;
    readonly sessionId: string;
  }>();
  readonly refreshMachine = output<string>();
  readonly revokeMachine = output<string>();

  protected readonly t = this.devicesCopy.text;

  protected readonly harnessOptions = computed<readonly SelectOption<HarnessId>[]>(() => {
    const hello = this.machine().hello;
    if (hello && hello.harnesses.length > 0) {
      return hello.harnesses.map(h => ({ value: h.harness, label: h.label }));
    }
    return DEFAULT_HARNESS_OPTIONS.map(h => ({ value: h.harness, label: h.label }));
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

  protected readonly sessionRows = computed<readonly SessionRowView[]>(() => {
    const m = this.machine();
    const harness = m.selectedHarness;
    const listing = m.sessionListing;
    if (!harness || !listing) return [];
    const activeKey = this.selectedSessionKey();
    const roomMap = this.roomsBySession();
    return listing.sessions.map(session => {
      const parsedMs = session.lastActiveAt ? Date.parse(session.lastActiveAt) : Number.NaN;
      const key = `${m.record.device}:${harness}:${session.id}`;
      return {
        session,
        key,
        activeAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
        rooms: roomMap.get(`${harness}:${session.id}`) ?? [],
        selected: activeKey === key,
      };
    });
  });

  protected onHarnessPick(harness: HarnessId | null): void {
    if (!harness) return;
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
