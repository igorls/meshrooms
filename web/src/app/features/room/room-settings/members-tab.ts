import { NgTemplateOutlet } from '@angular/common';
import type { ConfirmDevices, WaitingDevice } from './waiting-devices';
import { Component, ElementRef, computed, inject, input, output, signal, viewChild, viewChildren } from '@angular/core';
import { deriveActivity, type AgentActivity } from '@domain/browser/activity';
import { companyGroups, companyOf, type CompanyGroup } from '@domain/browser/company';
import { cleanDisplayName, type BrowserMember } from '@domain/browser/protocol';
import { MAX_ROOM_ADMINS } from '@domain/browser/relay-crypto';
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
import { Button } from '../../../ui/button/button';
import { CompanyBadge } from '../../../ui/company-badge/company-badge';
import { Icon } from '../../../ui/icon/icon';
import { Skeleton } from '../../../ui/skeleton/skeleton';
import { PaneCopy } from '../side-pane/shared/shared';
import { AgentRow, type ManagedAgentRoomInfo, type ReplyAuthorLink } from './agent-row';
import { LoadFailure } from '../../../boot/load-failure';
import { PersonRow } from './person-row';

/** With more members than this, a field above them finds one by name. */
const SEARCH_FROM = 8;

/** Room settings › Members: the people and agents in the room, what can be done about each, and adding another. */
@Component({
  selector: 'section[mrMembersTab]',
  imports: [AgentRow, Button, CompanyBadge, Icon, NgTemplateOutlet, PersonRow, Skeleton],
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
  private readonly loadFailure = inject(LoadFailure);
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly replyAuthorsByMember = input<Readonly<Record<string, readonly ReplyAuthorLink[]>>>({});
  readonly loading = input<boolean | undefined>(undefined);

  protected readonly effectiveLoading = computed(
    () => this.loading() ?? (this.roomStore ? !this.roomStore.hasStatus() : false)
  );

  readonly invitePerson = output();
  readonly connectAgent = output();
  readonly replaceAgent = output<BrowserMember>();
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
  protected readonly adminIds = computed(() => this.roomStore?.adminIds() ?? []);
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

  protected readonly canManageRoom = computed(
    () => this.roomStore?.canManageRoom() ?? this.isHostViewer()
  );

  protected readonly canSignAdminActions = computed(
    () => this.roomStore?.canAdminSign() ?? this.isHostViewer()
  );

  protected isAdminMember(memberId: string): boolean {
    return memberId !== this.ownerId() && this.adminIds().includes(memberId);
  }

  private hasActiveNonDelegatedDevice(member: BrowserMember): boolean {
    const trust = this.roomStore?.trust();
    if (!trust?.host) return true;
    if (member.unconfirmed) return false;
    const unconfirmed = new Set(trust.unconfirmed);
    const certified = new Set(trust.certified ?? []);
    return this.devices().some(
      d => d.memberId === member.id && !unconfirmed.has(d.id) && !certified.has(d.id)
    );
  }

  /**
   * Whether the viewer can transfer room host ownership to `member` right now: checks both host-device signing
   * readiness (`RoomStore.canTransferHost`) and that `member` has at least one active confirmed, non-delegated human
   * device in the verified roster (when the room uses a roster).
   */
  protected canTransferTo(member: BrowserMember): boolean {
    if (!this.roomStore) return this.isHostViewer() && member.id !== this.selfId();
    if (!this.roomStore.canTransferHost() || member.id === this.selfId()) return false;
    return this.hasActiveNonDelegatedDevice(member);
  }

  /** Strictly Host-only: whether `member` can be promoted to room admin right now (enforcing `MAX_ROOM_ADMINS`). */
  protected canPromoteAdmin(member: BrowserMember): boolean {
    if (
      member.id === this.selfId()
      || member.id === this.ownerId()
      || (member.role ?? 'human') !== 'human'
    ) {
      return false;
    }
    if (this.adminIds().includes(member.id) || this.adminIds().length >= MAX_ROOM_ADMINS) {
      return false;
    }
    if (!this.roomStore) return this.isHostViewer();
    if (!this.roomStore.canManageAdmins()) return false;
    return this.hasActiveNonDelegatedDevice(member);
  }

  /** Strictly Host-only: whether an existing admin `member` can be demoted right now. */
  protected canDemoteAdmin(member: BrowserMember): boolean {
    if (
      member.id === this.selfId()
      || member.id === this.ownerId()
      || !this.adminIds().includes(member.id)
    ) {
      return false;
    }
    return this.roomStore ? this.roomStore.canManageAdmins() : this.isHostViewer();
  }

  protected readonly reservedNames = computed(() =>
    (this.roomStore?.agentInvites() ?? []).map(i => i.name)
  );

  protected readonly replacementsWaiting = computed<ReadonlySet<string>>(
    () => new Set((this.roomStore?.replacementsWaiting() ?? []).map(r => r.replaceMemberId))
  );

  /** Members with a device the service lists that the host's roster has not confirmed yet. */
  protected readonly awaitingHost = computed<ReadonlySet<string>>(() => new Set(this.awaitingDevices().keys()));

  /** Those devices, by member, with the key each was listed under (what the host confirms, see onConfirmDevice). */
  protected readonly awaitingDevices = computed<ReadonlyMap<string, readonly WaitingDevice[]>>(() => {
    const waiting = new Set(this.roomStore?.trust().unconfirmed ?? []);
    const out = new Map<string, WaitingDevice[]>();
    if (!waiting.size) return out;
    for (const device of this.devices()) {
      if (!waiting.has(device.id) || !device.memberId) continue;
      out.set(device.memberId, [...(out.get(device.memberId) ?? []), { id: device.id, publicKey: device.publicKey }]);
    }
    return out;
  });

  /** Members the room's documents and canvas are not shared with yet, by this device's verified roster (history off). */
  protected readonly withoutWorkspace = computed<ReadonlySet<string>>(
    () => new Set(this.roomStore?.trust().withoutWorkspace ?? [])
  );

  /**
   * What the host or a roster-capable admin may confirm for a member: only while this device holds a verified roster
   * (`trust.host`). Non-host admins never confirm devices belonging to the host or another admin.
   */
  protected awaitingDevicesFor(member: BrowserMember): readonly WaitingDevice[] {
    const trust = this.roomStore?.trust();
    if (!trust?.host) return [];
    if (!this.isHostViewer()) {
      if (!this.roomStore?.canAdminSign()) return [];
      if (member.id === this.ownerId()) return [];
      if (member.id !== this.selfId() && this.adminIds().includes(member.id)) return [];
    }
    return this.awaitingDevices().get(member.id) ?? [];
  }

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
      const onlineAtService = memberDevices.some(d => Boolean((d as { session?: string; online?: boolean }).online || (d as { session?: string }).session));
      const memberRecords = memberDevices.map(d => records[d.id]);
      out.set(member.id, deriveActivity(memberRecords, isConnected, currentNow, onlineAtService));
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

  protected readonly searchable = computed(() => this.members().length > SEARCH_FROM);
  protected readonly query = signal('');
  private readonly needle = computed(() => (this.searchable() ? this.query().trim().toLocaleLowerCase() : ''));
  protected readonly searching = computed(() => this.needle() !== '');

  protected readonly people = computed(() => this.roster().people.filter(m => this.matches(m)));
  protected readonly agents = computed(() => this.roster().agents.filter(m => this.matches(m)));
  protected readonly noMatch = computed(() => this.searching() && this.people().length + this.agents().length === 0);

  /** The members by company, when more than one company is in the room; otherwise the two plain lists show. */
  protected readonly groups = computed(() =>
    this.searching() ? null : companyGroups(this.people(), this.agents(), this.selfId())
  );
  protected readonly ownCompanyId = computed(
    () => companyOf(this.selfMember(), new Map(this.people().map(p => [p.id, p])))?.id
  );

  private matches(member: BrowserMember): boolean {
    const needle = this.needle();
    return !needle || member.name.toLocaleLowerCase().includes(needle);
  }

  protected onSearch(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  /** Escape empties the field first; the next one closes the dialog. */
  protected onSearchEscape(event: Event): void {
    if (!this.query()) return;
    event.preventDefault();
    event.stopPropagation();
    this.query.set('');
  }

  protected groupLabel(group: CompanyGroup): string {
    const rm = this.t().roomSettings.members;
    return group.company ? this.paneCopy.format(rm.companySectionLabel, { company: group.company.name }) : rm.noCompanySectionLabel;
  }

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
      const rm = this.t().roomSettings.members;
      this.emitNotice(
        this.paneCopy.format(optedIn ? rm.curatorOptedInNotice : rm.curatorOptedOutNotice, {
          name: member.name,
        })
      );
    });
  }

  protected async onTransferHost(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      if (!this.commands) return;
      await this.commands.transferHost(this.roomId(), member.id);
      this.emitNotice(
        this.paneCopy.format(this.t().roomSettings.members.transferredNotice, { name: member.name })
      );
    });
  }

  protected async onToggleAdmin(event: {
    readonly member: BrowserMember;
    readonly makeAdmin: boolean;
  }): Promise<void> {
    const { member, makeAdmin } = event;
    await this.runAction(async () => {
      if (!this.commands) return;
      const current = this.adminIds();
      const next = makeAdmin
        ? Array.from(new Set([...current, member.id])).sort()
        : current.filter(id => id !== member.id);
      await this.commands.setAdmins(this.roomId(), next);
      const rm = this.t().roomSettings.members;
      this.emitNotice(
        this.paneCopy.format(makeAdmin ? rm.madeAdminNotice : rm.removedAdminNotice, {
          name: member.name,
        })
      );
    });
  }

  /** Withdraws a used replacement link still waiting for the host; the agent stays as it is. */
  protected async onCancelReplacement(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.run(this.roomId(), 'agent-invite', { replaceMemberId: member.id, cancel: true });
      this.emitNotice(
        this.paneCopy.format(this.t().roomSettings.members.replacementCancelledNotice, { name: member.name })
      );
    });
  }

  /**
   * The host confirms a member's devices its roster does not list yet: its own decision on the key the room service
   * names for them, as when it admits a request (BrowserPeers.confirmDevices). Nothing is sent to the service.
   */
  protected async onConfirmDevice(event: ConfirmDevices): Promise<void> {
    const { member, devices } = event;
    if (!devices.length) return;
    await this.runAction(async () => {
      // The devices with the keys the host was shown when it chose to confirm, under the member, role and operator it saw
      // them under, not whatever the room lists by now.
      const shownAs = { memberId: member.id, role: member.role === 'agent' ? 'agent' : 'human', ...(member.operatorId ? { operatorId: member.operatorId } : {}) };
      await this.commands?.run(this.roomId(), 'trust-confirm', { devices: devices.map(d => ({ id: d.id, publicKey: d.publicKey, member: shownAs })) });
      const allHaveKey = devices.every(d => Boolean(this.devices().find(cur => cur.id === d.id)?.enc));
      const rm = this.t().roomSettings.members;
      this.emitNotice(
        this.paneCopy.format(allHaveKey ? rm.deviceConfirmedNotice : rm.deviceConfirmedPendingKeyNotice, { name: member.name })
      );
    });
  }

  /** The host shares the room's documents and canvas with a member, earlier ones included (roster-workspace.ts). */
  protected async onShareWorkspace(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.shareWorkspace(this.roomId(), member.id);
      this.emitNotice(this.paneCopy.format(this.t().roomSettings.members.sharedWorkspaceNotice, { name: member.name }));
    });
  }

  protected async onRemoveMember(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.removeMember(this.roomId(), member.id);
      this.emitNotice(
        this.paneCopy.format(this.t().roomSettings.members.removedNotice, { name: member.name })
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
      // The picture's code loads only when one is picked; if it cannot be fetched, the page says so.
      const helper = await import('./avatar-upload').catch((error: unknown) => {
        this.loadFailure.fromChunk(error);
        return null;
      });
      if (!helper) return;
      const avatar = await helper.compressAvatarFile(file, this.t().roomSettings.you);
      const payload = targetId === this.selfId() ? { avatar } : { avatar, memberId: targetId };
      await this.commands?.run(this.roomId(), 'profile', payload);
      this.emitNotice(this.t().roomSettings.members.pictureUpdated);
    });
  }

  protected async onRemovePicture(member: BrowserMember): Promise<void> {
    await this.runAction(async () => {
      const payload =
        member.id === this.selfId()
          ? { avatar: null }
          : { avatar: null, memberId: member.id };
      await this.commands?.run(this.roomId(), 'profile', payload);
      this.emitNotice(this.t().roomSettings.members.pictureRemoved);
    });
  }

  protected async onRenameAgent(ev: { readonly member: BrowserMember; readonly name: string }): Promise<void> {
    const { member, name } = ev;
    this.renameErrorByMember.update(prev => ({ ...prev, [member.id]: null }));
    try {
      await this.commands?.renameAgent(this.roomId(), member.id, name);
      const cleaned = cleanDisplayName(name);
      this.emitNotice(
        this.paneCopy.format(this.t().roomSettings.members.rename.renamedNotice, {
          from: member.name,
          to: cleaned,
        })
      );
      this.agentRows().find(r => r.member().id === member.id)?.closeRename();
    } catch (error) {
      const msg = this.paneCopy.errorMessage(error, this.t().roomSettings.members.rename.errorFallback);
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
