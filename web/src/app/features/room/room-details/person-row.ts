import {
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { deviceFingerprint, type BrowserMember } from '@domain/browser/protocol';
import type { ConfirmDevices, WaitingDevice } from './waiting-devices';
import { Avatar } from '../../../ui/avatar/avatar';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { MemberMenu } from '../../../ui/member-menu/member-menu';
import type { MemberMenuAction, MemberMenuTarget } from '../../../ui/member-menu/member-menu.model';
import { PaneCopy, toMemberView } from '../side-pane/shared/shared';
import { WorkspaceShareConfirm } from '../workspace/workspace-share-confirm';

@Component({
  selector: 'mr-person-row',
  imports: [Avatar, InlineConfirm, MemberMenu, WorkspaceShareConfirm],
  templateUrl: './person-row.html',
  styleUrl: './person-row.css',
})
export class PersonRow {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  protected readonly t = this.paneCopy.text;

  readonly member = input.required<BrowserMember>();
  readonly selfId = input<string | undefined>(undefined);
  readonly ownerId = input<string | undefined>(undefined);
  readonly isHostViewer = input<boolean>(false);
  readonly deviceCount = input<number>(0);
  readonly agentCount = input<number>(0);
  /** One of this person's devices is listed but not yet confirmed by the host's roster. */
  readonly deviceAwaitingHost = input<boolean>(false);
  /** Those devices, with the key each is listed under. */
  readonly awaitingDevices = input<readonly WaitingDevice[]>([]);
  readonly busy = input<boolean>(false);
  readonly avatarUrl = input<string | null | undefined>(undefined);
  /** The room's documents and canvas are not shared with this person yet (history for newcomers off). */
  readonly withoutWorkspace = input<boolean>(false);

  readonly transferHost = output<BrowserMember>();
  readonly removePicture = output<BrowserMember>();
  readonly removeMember = output<BrowserMember>();
  /** The host confirms this person's devices its roster does not list yet. */
  readonly confirmDevice = output<ConfirmDevices>();
  /** The host shares the room's documents and canvas with this person (confirmed: it cannot be taken back). */
  readonly shareWorkspace = output<BrowserMember>();

  protected readonly confirming = signal<'transfer' | 'remove' | 'device' | 'share' | null>(null);
  /** The devices, with their keys, as shown when the host chose to confirm them: exactly these are confirmed. */
  protected readonly confirmingDevices = signal<readonly WaitingDevice[]>([]);
  private readonly memberMenu = viewChild(MemberMenu);

  protected readonly isSelf = computed(() => this.member().id === this.selfId());
  protected readonly isOwner = computed(() => this.member().id === this.ownerId());

  protected readonly avatarView = computed(() =>
    toMemberView(this.member(), this.member().name, this.avatarUrl())
  );

  protected readonly youTag = computed(() => {
    const suffix = this.t().roomDetails.members.youSuffix;
    return suffix.replace('{name}', '').trimStart();
  });

  protected readonly deviceLabel = computed(() =>
    this.paneCopy.plural(this.t().roomDetails.members.deviceCount, this.deviceCount())
  );

  protected readonly canTransfer = computed(
    () => this.isHostViewer() && !this.isSelf()
  );

  protected readonly canRemove = computed(
    () => this.isHostViewer() && !this.isSelf() && !this.isOwner()
  );

  protected readonly canRemovePicture = computed(
    () => this.isHostViewer() && !this.isSelf() && !!this.member().avatar
  );

  protected readonly menuTarget = computed<MemberMenuTarget>(() => ({
    id: this.member().id,
    name: this.member().name,
  }));

  protected readonly actionsAriaLabel = computed(() =>
    this.paneCopy.format(this.t().roomDetails.members.actionsFor, { name: this.member().name })
  );

  protected readonly menuActions = computed<readonly MemberMenuAction[]>(() => {
    const rm = this.t().roomDetails.members;
    const actions: MemberMenuAction[] = [];
    if (this.canTransfer()) {
      actions.push({ id: 'transfer', label: rm.makeHost });
    }
    if (this.isHostViewer() && this.awaitingDevices().length) {
      actions.push({ id: 'confirm-device', label: rm.confirmDevice });
    }
    if (this.isHostViewer() && this.withoutWorkspace() && !this.isSelf()) {
      actions.push({ id: 'share-workspace', label: rm.shareWorkspace });
    }
    if (this.canRemovePicture()) {
      actions.push({ id: 'clear-avatar', label: rm.removePicture });
    }
    if (this.canRemove()) {
      actions.push({ id: 'remove', label: rm.removePerson, tone: 'danger' });
    }
    return actions;
  });

  protected readonly confirmTransferMessage = computed(() =>
    this.paneCopy.format(this.t().roomDetails.members.confirmTransfer, {
      name: this.member().name,
    })
  );

  protected readonly confirmRemoveMessage = computed(() => {
    const rm = this.t().roomDetails.members;
    const count = this.agentCount();
    if (count > 0) {
      return this.paneCopy.plural(rm.confirmRemoveMemberWithAgents, count, {
        name: this.member().name,
      });
    }
    return this.paneCopy.format(rm.confirmRemoveMember, { name: this.member().name });
  });

  protected onMenuChose(actionId: string): void {
    if (actionId === 'transfer') {
      this.confirming.set('transfer');
    } else if (actionId === 'remove') {
      this.confirming.set('remove');
    } else if (actionId === 'clear-avatar') {
      this.removePicture.emit(this.member());
      this.restoreMenuFocus();
    } else if (actionId === 'confirm-device') {
      this.openConfirmDevices();
    } else if (actionId === 'share-workspace') {
      this.confirming.set('share');
    }
  }

  protected openConfirmDevices(): void {
    this.confirmingDevices.set(this.awaitingDevices());
    this.confirming.set('device');
  }

  protected onConfirmShare(): void {
    this.confirming.set(null);
    this.shareWorkspace.emit(this.member());
    this.restoreMenuFocus();
  }

  protected readonly confirmDeviceMessage = computed(() =>
    this.paneCopy.format(this.t().roomDetails.members.confirmDeviceMessage, {
      name: this.member().name,
      fingerprints: this.confirmingDevices().map(d => deviceFingerprint(d.id)).join(', '),
    })
  );

  protected onConfirmDevices(): void {
    const devices = this.confirmingDevices();
    this.confirming.set(null);
    this.confirmingDevices.set([]);
    this.confirmDevice.emit({ member: this.member(), devices });
    this.restoreMenuFocus();
  }

  protected onConfirmTransfer(): void {
    this.confirming.set(null);
    this.transferHost.emit(this.member());
  }

  protected onConfirmRemove(): void {
    this.confirming.set(null);
    this.removeMember.emit(this.member());
  }

  protected onCancelConfirm(): void {
    this.confirming.set(null);
    this.restoreMenuFocus();
  }

  private restoreMenuFocus(): void {
    afterNextRender(
      () => {
        this.memberMenu()?.focusTrigger();
      },
      { injector: this.injector }
    );
  }
}
