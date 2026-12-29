import { Component, computed, inject, input, output, signal } from '@angular/core';
import { decisionRulesOf } from '@domain/browser/decision-rules';
import { newcomersOf, type NewcomerMode, type RoomSettings } from '@domain/browser/protocol';
import { activeRoleLease, curatorSettingOf, type CuratorSetting } from '@domain/browser/roles';
import {
  DEFAULT_AGENT_LOOP_GUARD,
  loopGuardLimits,
  type AgentLoopGuardPreset,
  type Floor,
} from '@domain/collab';
import { Clock } from '../../../platform/clock';
import { Formatters } from '../../../platform/i18n/formatters';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { PaneCopy } from '../side-pane/shared/shared';
import { CuratorControl } from './curator-control';
import { DecisionRulesControl, closeAfterLabel, type DecisionRulesChoice } from './decision-rules-control';
import { FloorControl } from './floor-control';
import { LoopGuardControl } from './loop-guard-control';
import { NewcomersControl } from './newcomers-control';
import { SettingsGroup } from './settings-group';

interface RuleSummary {
  readonly heading: string;
  readonly lines: readonly string[];
}

/** Room settings › Rules: the host changes them; everyone else reads what they are. */
@Component({
  selector: 'section[mrRulesTab]',
  imports: [Button, CheckboxRow, CuratorControl, DecisionRulesControl, FloorControl, LoopGuardControl, NewcomersControl, SettingsGroup],
  templateUrl: './rules-tab.html',
  styleUrl: './rules-tab.css',
  host: {
    class: 'mr-rules-tab',
  },
})
export class RulesTab {
  private readonly paneCopy = inject(PaneCopy);
  private readonly clock = inject(Clock);
  private readonly formatters = inject(Formatters);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly openAudit = output();
  readonly notice = output<string>();

  protected readonly actionBusy = signal(false);
  protected readonly curatorResetNonce = signal(0);
  protected readonly decisionRulesResetNonce = signal(0);

  protected readonly roomId = computed(() => this.roomIdInput() ?? this.roomIdToken);
  protected readonly admitted = computed(() => this.roomStore?.admitted() ?? true);
  protected readonly isHost = computed(() => this.roomStore?.isHost() ?? false);
  protected readonly canManageRoom = computed(() => this.roomStore?.canManageRoom() ?? this.isHost());
  protected readonly canChangeNewcomers = computed(() =>
    this.roomStore ? this.roomStore.canAdminSign() : this.canManageRoom()
  );
  protected readonly newcomersDisabledNote = computed(() =>
    !this.isHost() && this.canManageRoom() && !this.canChangeNewcomers()
      ? this.t().roomSettings.rules.newcomersLegacyNote
      : null
  );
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
  protected readonly decisionRules = computed(() => decisionRulesOf(this.settings()));
  protected readonly newcomers = computed<NewcomerMode>(() => newcomersOf(this.settings()));
  protected readonly newcomersSince = computed(() => this.roomStore?.trust().newcomers?.since);
  /** What new members can see as the host asked for it, until its signed device list carries it. */
  protected readonly newcomersAsked = computed(() => this.roomStore?.trust().asked?.history);

  protected readonly busy = computed(
    () => this.actionBusy() || (this.roomStore?.busy() ?? false) || (this.commands?.busy() ?? false)
  );

  /** The rules as sentences, under the same headings the host sets them under. */
  protected readonly summaryGroups = computed<readonly RuleSummary[]>(() => {
    const s = this.settings();
    if (!s) return [];
    const r = this.t().roomSettings.rules;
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
    const rs = this.t().roomSettings;
    return [
      {
        heading: rs.agentsGroup,
        lines: [
          floorSummary,
          loopGuardSummary,
          s.agentAssignmentsWake ? r.agentAssignmentsWakeSummaryOn : r.agentAssignmentsWakeSummaryOff,
          curatorSummary,
        ],
      },
      {
        heading: rs.joiningGroup,
        lines: [
          this.newcomersSummary(),
          s.guestAgentApproval ? r.guestAgentApprovalSummaryOn : r.guestAgentApprovalSummaryOff,
          s.hostApprovesDevices ? r.hostApprovesDevicesSummaryOn : r.hostApprovesDevicesSummaryOff,
        ],
      },
      { heading: rs.decisionsGroup, lines: [this.decisionVotesSummary(), this.decisionDeadlineSummary()] },
    ];
  });

  private decisionVotesSummary(): string {
    const d = this.t().roomSettings.rules.decisions;
    const votes = this.decisionRules()?.minVotes;
    return votes ? this.paneCopy.plural(d.votesSummary, votes) : d.majoritySummary;
  }

  private decisionDeadlineSummary(): string {
    const d = this.t().roomSettings.rules.decisions;
    const hours = this.decisionRules()?.closeAfterHours;
    return hours
      ? this.paneCopy.format(d.closeAfterSummary, { time: closeAfterLabel(hours, this.paneCopy) })
      : d.noDeadlineSummary;
  }

  protected async onDecisionRulesChange(decisionRules: DecisionRulesChoice): Promise<void> {
    await this.changeSettings({ decisionRules }, this.t().roomSettings.rules.decisions.notice);
  }

  private newcomersSummary(): string {
    const r = this.t().roomSettings.rules;
    const mode = this.newcomers();
    if (mode === 'after') return r.newcomersAfterSummary;
    if (mode === 'all') return r.newcomersAllSummary;
    const since = this.newcomersSince();
    return since === undefined
      ? r.newcomersSinceUnknownSummary
      : this.paneCopy.format(r.newcomersSinceSummary, { date: this.formatters.dayAndTime(since) });
  }

  protected async onNewcomersChange(newcomers: NewcomerMode): Promise<void> {
    const r = this.t().roomSettings.rules;
    const noticeMsg =
      newcomers === 'after'
        ? r.newcomersAfterNotice
        : newcomers === 'all'
          ? r.newcomersAllNotice
          : r.newcomersSinceNotice;
    await this.changeSettings({ newcomers }, noticeMsg);
  }

  protected async onCuratorChange(curator: CuratorSetting): Promise<void> {
    const c = this.t().roomSettings.rules.curator;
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
    const f = this.t().roomSettings.rules.floors;
    const noticeMsg =
      floor === 'humans-first'
        ? f.humansFirstNotice
        : floor === 'people-and-agents'
          ? f.peopleAndAgentsNotice
          : f.openNotice;
    await this.changeSettings({ floor }, noticeMsg);
  }

  protected async onLoopGuardChange(agentLoopGuard: AgentLoopGuardPreset): Promise<void> {
    const g = this.t().roomSettings.rules.loopGuard;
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
      | 'hostApprovesDevices',
    checked: boolean
  ): Promise<void> {
    const r = this.t().roomSettings.rules;
    const noticeByKey: Record<typeof key, readonly [string, string]> = {
      agentAssignmentsWake: [r.agentAssignmentsWakeOn, r.agentAssignmentsWakeOff],
      guestAgentApproval: [r.guestAgentApprovalOn, r.guestAgentApprovalOff],
      hostApprovesDevices: [r.hostApprovesDevicesOn, r.hostApprovesDevicesOff],
    };
    const [onMsg, offMsg] = noticeByKey[key];
    await this.changeSettings({ [key]: checked }, checked ? onMsg : offMsg);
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
      if ('decisionRules' in change) this.decisionRulesResetNonce.update(n => n + 1);
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }
}
