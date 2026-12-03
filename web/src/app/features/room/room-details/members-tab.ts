import { Component, ElementRef, computed, inject, input, output, signal, viewChild, viewChildren } from '@angular/core';
import { deriveActivity, type AgentActivity } from '@domain/browser/activity';
import { cleanDisplayName, type BrowserMember } from '@domain/browser/protocol';
import { activeRoleLease } from '@domain/browser/roles';
import { sortRoomMembers } from '@domain/browser/work-stream';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Clock } from '../../../platform/clock';
import { LocalAgentsStore } from '../../../state/local/local-agents-store';
import { BoardStore } from '../../../state/room/board-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { Skeleton } from '../../../ui/skeleton/skeleton';
import { PaneCopy } from '../side-pane/shared/shared';
import { AgentRow, type ManagedAgentRoomInfo, type ReplyAuthorLink } from './agent-row';
import { compressAvatarFile } from './avatar-upload';
import { PersonRow } from './person-row';

@Component({
  selector: 'section[mrMembersTab]',
  imports: [AgentRow, PersonRow, Skeleton],
  templateUrl: './members-tab.html',
  styleUrl: './members-tab.css',
  host: {
    class: 'mr-members-tab',
  },
})
export class MembersTab {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  private readonly clock = inject(Clock);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly presenceStore = inject(PresenceStore, { optional: true });
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly bridgeAgentsStore = inject(LocalAgentsStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly replyAuthorsByMember = input<Readonly<Record<string, readonly ReplyAuthorLink[]>>>({});
  readonly loading = input<boolean | undefined>(undefined);

  protected readonly effectiveLoading = computed(
    () => this.loading() ?? (this.roomStore ? !this.roomStore.hasStatus() : false)
  );

  readonly connectAgent = output();
  readonly openTask = output<string>();
  readonly showMessage = output<string>();
  readonly openSessions = output<string>();
  readonly notice = output<string>();

  private readonly avatarInput = viewChild<ElementRef<HTMLInputElement>>('avatarInput');
  private readonly agentRows = viewChildren(AgentRow);

  private readonly avatarTargetMemberId = signal<string | null>(null);
  protected readonly actionBusy = signal(false);
  protected readonly renameErrorByMember = signal<Readonly<Record<string, string | null>>>({});

  protected readonly roomId = computed(() => this.roomIdInput() ?? this.roomIdToken);
  protected readonly isDesktopBridge = computed(() => this.plane.isLocal);
  protected readonly now = computed(() => this.clock.halfMinute());
  protected readonly members = computed(() => this.roomStore?.members() ?? []);
  protected readonly selfId = computed(() => this.roomStore?.memberId());
  protected readonly ownerId = computed(() => this.roomStore?.ownerId());
  protected readonly devices = computed(() => this.roomStore?.devices() ?? []);
  protected readonly tasks = computed(() => this.boardStore?.tasks() ?? []);
  protected readonly busy = computed(
    () => this.actionBusy() || (this.roomStore?.busy() ?? false) || (this.commands?.busy() ?? false)
  );

  protected readonly selfMember = computed(() =>
    this.members().find(m => m.id === this.selfId())
  );

  protected readonly isHostViewer = computed(
    () => !!this.selfId() && this.selfId() === this.ownerId()
  );

  protected readonly reservedNames = computed(() =>
    (this.roomStore?.agentInvites() ?? []).map(i => i.name)
  );

  protected readonly activeCuratorId = computed(
    () => activeRoleLease(this.roomStore?.roleLeases(), 'curator', this.now())?.memberId ?? null
  );

  protected readonly curatorOptInIds = computed<ReadonlySet<string>>(() => {
    const out = new Set<string>();
    for (const opt of this.roomStore?.roleOptIns() ?? []) {
      if (opt.role === 'curator' && opt.optedIn) out.add(opt.memberId);
    }
    return out;
  });

  protected readonly activitiesMap = computed<ReadonlyMap<string, AgentActivity>>(() => {
    const records = this.presenceStore?.activity() ?? {};
    const connectedSet = new Set(this.presenceStore?.connected() ?? []);
    const devices = this.devices();
    const currentNow = this.now();
    const out = new Map<string, AgentActivity>();

    for (const member of this.members()) {
      if (member.role !== 'agent') continue;
      const memberDevices = devices.filter(d => d.memberId === member.id);
      const isConnected = memberDevices.some(d => connectedSet.has(d.id));
      const memberRecords = memberDevices.map(d => records[d.id]);
      out.set(member.id, deriveActivity(memberRecords, isConnected, currentNow));
    }
    return out;
  });

  private readonly roster = computed(() =>
    sortRoomMembers(
      [...this.members()],
      this.activitiesMap(),
      this.ownerId(),
      this.selfId()
    )
  );

  protected readonly people = computed(() => this.roster().people);
  protected readonly agents = computed(() => this.roster().agents);

  protected readonly managedByMemberId = computed<ReadonlyMap<string, ManagedAgentRoomInfo>>(() => {
    const out = new Map<string, ManagedAgentRoomInfo>();
    const activeRoom = this.roomId();
    for (const agent of this.bridgeAgentsStore?.agents() ?? []) {
      const roomEntry = agent.rooms.find(
        r => !!r.memberId && (!activeRoom || r.roomId === activeRoom)
      );
      if (roomEntry?.memberId) {
        out.set(roomEntry.memberId, { id: agent.id, binding: roomEntry.binding });
      }
    }
    return out;
  });

  protected deviceCountFor(memberId: string): number {
    return this.devices().filter(d => d.memberId === memberId).length;
  }

  protected agentCountFor(memberId: string): number {
    return this.members().filter(m => m.role === 'agent' && m.operatorId === memberId).length;
  }

  protected activityFor(memberId: string): AgentActivity {
    return this.activitiesMap().get(memberId) ?? { state: 'offline' };
  }

  protected avatarUrlFor(memberId: string): string | undefined {
    const urls = this.avatarUrls();
    return Object.prototype.hasOwnProperty.call(urls, memberId) ? urls[memberId] : undefined;
  }

  protected replyLinksFor(memberId: string): readonly ReplyAuthorLink[] {
    const map = this.replyAuthorsByMember();
    return Object.prototype.hasOwnProperty.call(map, memberId) ? map[memberId] : [];
  }

  protected managedFor(memberId: string): ManagedAgentRoomInfo | undefined {
    return this.managedByMemberId().get(memberId);
  }

  protected renameErrorFor(memberId: string): string | null {
    return this.renameErrorByMember()[memberId] ?? null;
  }

  protected isCurator(memberId: string): boolean {
    return this.activeCuratorId() === memberId;
  }

  protected isCuratorOptedIn(memberId: string): boolean {
    return this.curatorOptInIds().has(memberId);
  }

  protected async onToggleCuratorOptIn(ev: {
    readonly member: BrowserMember;
    readonly optedIn: boolean;
  }): Promise<void> {
    const { member, optedIn } = ev;
    await this.runAction(async () => {
      await this.plane.session(this.roomId(), {
        kind: 'roleOptIn',
        role: 'curator',
        memberId: member.id,
        optedIn,
      });
      const rm = this.t().roomDetails.members;
      this.emitNotice(
        this.paneCopy.format(optedIn ? rm.curatorOptedInNotice : rm.curatorOptedOutNotice, {
          name: member.name,
        })
      );
    });
  }

  protected async onTransferHost(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.transferHost(this.roomId(), member.id);
      this.emitNotice(
        this.paneCopy.format(this.t().roomDetails.members.transferredNotice, { name: member.name })
      );
    });
  }

  protected async onRemoveMember(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.removeMember(this.roomId(), member.id);
      this.emitNotice(
        this.paneCopy.format(this.t().roomDetails.members.removedNotice, { name: member.name })
      );
    });
  }

  protected onSetPicture(member: BrowserMember): void {
    this.avatarTargetMemberId.set(member.id);
    this.avatarInput()?.nativeElement.click();
  }

  protected async onAvatarFilePicked(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    const targetId = this.avatarTargetMemberId();
    this.avatarTargetMemberId.set(null);
    if (!file || !targetId) return;

    await this.runAction(async () => {
      const avatar = await compressAvatarFile(file, this.t().roomDetails.you);
      const payload = targetId === this.selfId() ? { avatar } : { avatar, memberId: targetId };
      await this.commands?.run(this.roomId(), 'profile', payload);
      this.emitNotice(this.t().roomDetails.members.pictureUpdated);
    });
  }

  protected async onRemovePicture(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      const payload =
        member.id === this.selfId()
          ? { avatar: null }
          : { avatar: null, memberId: member.id };
      await this.commands?.run(this.roomId(), 'profile', payload);
      this.emitNotice(this.t().roomDetails.members.pictureRemoved);
    });
  }

  protected async onRenameAgent(ev: { readonly member: BrowserMember; readonly name: string }): Promise<void> {
    const { member, name } = ev;
    this.renameErrorByMember.update(prev => ({ ...prev, [member.id]: null }));
    try {
      await this.commands?.renameAgent(this.roomId(), member.id, name);
      const cleaned = cleanDisplayName(name);
      this.emitNotice(
        this.paneCopy.format(this.t().roomDetails.members.rename.renamedNotice, {
          from: member.name,
          to: cleaned,
        })
      );
      this.agentRows().find(r => r.member().id === member.id)?.closeRename();
    } catch (error) {
      const msg = this.paneCopy.errorMessage(error, this.t().roomDetails.members.rename.errorFallback);
      this.renameErrorByMember.update(prev => ({ ...prev, [member.id]: msg }));
    }
  }

  private async runAction(fn: () => Promise<void>): Promise<void> {
    if (this.actionBusy()) return;
    this.actionBusy.set(true);
    this.roomStore?.setError(null);
    try {
      await fn();
    } catch (error) {
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }

  private emitNotice(message: string): void {
    this.roomStore?.setNotice(message);
    this.notice.emit(message);
  }
}
