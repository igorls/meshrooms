import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { RoomSettings } from '@domain/browser/protocol';
import { activeRoleLease, curatorSettingOf, type CuratorSetting } from '@domain/browser/roles';
import {
  DEFAULT_AGENT_LOOP_GUARD,
  loopGuardLimits,
  type AgentLoopGuardPreset,
  type Floor,
} from '@domain/collab';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Clock } from '../../../platform/clock';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { PaneCopy } from '../side-pane/shared/shared';
import { CuratorControl } from './curator-control';
import { FloorControl } from './floor-control';
import { LoopGuardControl } from './loop-guard-control';

@Component({
  selector: 'section[mrRulesTab]',
  imports: [Button, CheckboxRow, CuratorControl, FloorControl, InlineConfirm, LoopGuardControl],
  templateUrl: './rules-tab.html',
  styleUrl: './rules-tab.css',
  host: {
    class: 'mr-rules-tab',
  },
})
export class RulesTab {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  private readonly clock = inject(Clock);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly openAudit = output();
  readonly notice = output<string>();

  protected readonly confirmingDelete = signal(false);
  protected readonly actionBusy = signal(false);
  protected readonly curatorResetNonce = signal(0);

  protected readonly roomId = computed(() => this.roomIdInput() ?? this.roomIdToken);
  protected readonly isDesktopBridge = computed(() => this.plane.isLocal);
  protected readonly admitted = computed(() => this.roomStore?.admitted() ?? true);
  protected readonly isHost = computed(() => this.roomStore?.isHost() ?? false);
  protected readonly title = computed(() => this.roomStore?.title() ?? '');
  protected readonly settings = computed(() => this.roomStore?.settings());
  protected readonly now = computed(() => this.clock.halfMinute());
  protected readonly members = computed(() => this.roomStore?.members() ?? []);
  protected readonly agents = computed(() => this.members().filter(m => m.role === 'agent'));
  protected readonly roleLeases = computed(() => this.roomStore?.roleLeases() ?? []);
  protected readonly roleOptIns = computed(() => this.roomStore?.roleOptIns() ?? []);
  protected readonly curatorSetting = computed<CuratorSetting>(() =>
    curatorSettingOf(this.settings())
  );
  protected readonly loopGuardPreset = computed<AgentLoopGuardPreset>(
    () => this.settings()?.agentLoopGuard ?? DEFAULT_AGENT_LOOP_GUARD
  );
  protected readonly historyForNewcomers = computed(
    () => this.settings()?.historyForNewcomers ?? this.roomStore?.historyForNewcomers() ?? false
  );
  /** History for newcomers as the host asked for it, until its signed device list carries it. */
  protected readonly historyAsked = computed(() => this.roomStore?.trust().asked?.history);

  protected readonly busy = computed(
    () => this.actionBusy() || (this.roomStore?.busy() ?? false) || (this.commands?.busy() ?? false)
  );

  protected readonly deleteConfirmMessage = computed(() =>
    this.paneCopy.format(this.t().roomDetails.rules.deleteRoomConfirm, { title: this.title() })
  );

  protected readonly summaryLines = computed<readonly string[]>(() => {
    const s = this.settings();
    if (!s) return [];
    const r = this.t().roomDetails.rules;
    const preset = s.agentLoopGuard ?? DEFAULT_AGENT_LOOP_GUARD;
    const limits = loopGuardLimits(preset);
    const floorSummary =
      s.floor === 'humans-first'
        ? r.floors.humansFirstSummary
        : s.floor === 'people-and-agents'
          ? preset === 'off'
            ? r.floors.peopleAndAgentsSummaryUnlimited
            : this.paneCopy.format(r.floors.peopleAndAgentsSummary, {
                chainLimit: limits.chainLimit,
                roomLimit: limits.roomLimit,
              })
          : r.floors.openSummary;
    const loopGuardSummary =
      preset === 'extended'
        ? r.loopGuard.extendedSummary
        : preset === 'off'
          ? r.loopGuard.offSummary
          : r.loopGuard.standardSummary;
    const curator = this.curatorSetting();
    const c = r.curator;
    let curatorSummary: string;
    if (curator.mode === 'off') {
      curatorSummary = c.summaryOff;
    } else if (curator.mode === 'auto') {
      const lease = activeRoleLease(this.roleLeases(), 'curator', this.now());
      const holder = lease ? this.members().find(m => m.id === lease.memberId)?.name : undefined;
      curatorSummary = holder
        ? this.paneCopy.format(c.summaryAutoActive, { name: holder })
        : c.summaryAutoVacant;
    } else {
      const pinned = curator.memberId
        ? this.members().find(m => m.id === curator.memberId)?.name
        : undefined;
      curatorSummary = pinned
        ? this.paneCopy.format(c.summaryManual, { name: pinned })
        : c.summaryManualUnassigned;
    }
    return [
      floorSummary,
      loopGuardSummary,
      s.agentAssignmentsWake ? r.agentAssignmentsWakeSummaryOn : r.agentAssignmentsWakeSummaryOff,
      s.guestAgentApproval ? r.guestAgentApprovalSummaryOn : r.guestAgentApprovalSummaryOff,
      s.hostApprovesDevices ? r.hostApprovesDevicesSummaryOn : r.hostApprovesDevicesSummaryOff,
      this.historyForNewcomers()
        ? r.historyForNewcomersSummaryOn
        : r.historyForNewcomersSummaryOff,
      curatorSummary,
    ];
  });

  protected async onCuratorChange(curator: CuratorSetting): Promise<void> {
    const c = this.t().roomDetails.rules.curator;
    let noticeMsg: string;
    if (curator.mode === 'off') {
      noticeMsg = c.offNotice;
    } else if (curator.mode === 'auto') {
      noticeMsg = c.autoNotice;
    } else {
      const name =
        this.agents().find(a => a.id === curator.memberId)?.name ??
        this.t().thisWork.formerMember;
      noticeMsg = this.paneCopy.format(c.manualNotice, { name });
    }
    await this.changeSettings({ curator }, noticeMsg);
  }

  protected async onFloorChange(floor: Floor): Promise<void> {
    const f = this.t().roomDetails.rules.floors;
    const noticeMsg =
      floor === 'humans-first'
        ? f.humansFirstNotice
        : floor === 'people-and-agents'
          ? f.peopleAndAgentsNotice
          : f.openNotice;
    await this.changeSettings({ floor }, noticeMsg);
  }

  protected async onLoopGuardChange(agentLoopGuard: AgentLoopGuardPreset): Promise<void> {
    const g = this.t().roomDetails.rules.loopGuard;
    const noticeMsg =
      agentLoopGuard === 'extended'
        ? g.extendedNotice
        : agentLoopGuard === 'off'
          ? g.offNotice
          : g.standardNotice;
    await this.changeSettings({ agentLoopGuard }, noticeMsg);
  }

  protected async onToggleSetting(
    key:
      | 'agentAssignmentsWake'
      | 'guestAgentApproval'
      | 'hostApprovesDevices'
      | 'historyForNewcomers',
    checked: boolean
  ): Promise<void> {
    const r = this.t().roomDetails.rules;
    const noticeByKey: Record<typeof key, readonly [string, string]> = {
      agentAssignmentsWake: [r.agentAssignmentsWakeOn, r.agentAssignmentsWakeOff],
      guestAgentApproval: [r.guestAgentApprovalOn, r.guestAgentApprovalOff],
      hostApprovesDevices: [r.hostApprovesDevicesOn, r.hostApprovesDevicesOff],
      historyForNewcomers: [r.historyForNewcomersOn, r.historyForNewcomersOff],
    };
    const [onMsg, offMsg] = noticeByKey[key];
    await this.changeSettings({ [key]: checked }, checked ? onMsg : offMsg);
  }

  protected async onConfirmDeleteRoom(): Promise<void> {
    if (this.actionBusy()) return;
    this.confirmingDelete.set(false);
    this.actionBusy.set(true);
    this.roomStore?.setError(null);
    try {
      await this.commands?.closeRoom(this.roomId());
      const msg = this.t().roomDetails.rules.deletedNotice;
      this.roomStore?.setNotice(msg);
      this.notice.emit(msg);
    } catch (error) {
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }

  private async changeSettings(change: Partial<RoomSettings>, noticeMsg: string): Promise<void> {
    if (this.actionBusy()) return;
    this.actionBusy.set(true);
    this.roomStore?.setError(null);
    try {
      await this.commands?.updateSettings(this.roomId(), change);
      this.roomStore?.setNotice(noticeMsg);
      this.notice.emit(noticeMsg);
    } catch (error) {
      if ('curator' in change) {
        this.curatorResetNonce.update(n => n + 1);
      }
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }
}
