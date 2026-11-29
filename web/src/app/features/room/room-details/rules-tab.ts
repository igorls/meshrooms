import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { RoomSettings } from '@domain/browser/protocol';
import { AGENT_CHAIN_LIMIT, AGENT_ROOM_LIMIT, type Floor } from '@domain/collab';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { PaneCopy } from '../side-pane/shared/shared';
import { FloorControl } from './floor-control';

@Component({
  selector: 'section[mrRulesTab]',
  imports: [Button, CheckboxRow, FloorControl, InlineConfirm],
  templateUrl: './rules-tab.html',
  styleUrl: './rules-tab.css',
  host: {
    class: 'mr-rules-tab',
  },
})
export class RulesTab {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly notice = output<string>();

  protected readonly confirmingDelete = signal(false);
  protected readonly actionBusy = signal(false);

  protected readonly roomId = computed(() => this.roomIdInput() ?? this.roomIdToken);
  protected readonly isDesktopBridge = computed(() => this.plane.isLocal);
  protected readonly isHost = computed(() => this.roomStore?.isHost() ?? false);
  protected readonly title = computed(() => this.roomStore?.title() ?? '');
  protected readonly settings = computed(() => this.roomStore?.settings());
  protected readonly historyForNewcomers = computed(
    () => this.settings()?.historyForNewcomers ?? this.roomStore?.historyForNewcomers() ?? false
  );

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
    const floorSummary =
      s.floor === 'humans-first'
        ? r.floors.humansFirstSummary
        : s.floor === 'people-and-agents'
          ? this.paneCopy.format(r.floors.peopleAndAgentsSummary, {
              chainLimit: AGENT_CHAIN_LIMIT,
              roomLimit: AGENT_ROOM_LIMIT,
            })
          : r.floors.openSummary;
    return [
      floorSummary,
      s.agentAssignmentsWake ? r.agentAssignmentsWakeSummaryOn : r.agentAssignmentsWakeSummaryOff,
      s.guestAgentApproval ? r.guestAgentApprovalSummaryOn : r.guestAgentApprovalSummaryOff,
      s.hostApprovesDevices ? r.hostApprovesDevicesSummaryOn : r.hostApprovesDevicesSummaryOff,
      this.historyForNewcomers()
        ? r.historyForNewcomersSummaryOn
        : r.historyForNewcomersSummaryOff,
    ];
  });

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
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }
}
