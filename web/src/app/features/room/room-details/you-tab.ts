import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Button } from '../../../ui/button/button';
import { Disclosure } from '../../../ui/disclosure/disclosure';
import { Icon } from '../../../ui/icon/icon';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { Avatar } from '../../../ui/avatar/avatar';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { HistoryPairing } from '../../desktop-pairing/desktop-pairing';
import { LocalePicker, RoomTonePicker, ThemePicker } from '../../shell/shell';
import { PaneCopy, toMemberView } from '../side-pane/shared/shared';
import { LoadFailure } from '../../../boot/load-failure';
import { NotificationLevel } from './notification-level';

@Component({
  selector: 'section[mrYouTab]',
  imports: [
    Avatar,
    Button,
    Disclosure,
    HistoryPairing,
    Icon,
    InlineConfirm,
    LocalePicker,
    NotificationLevel,
    RoomTonePicker,
    ThemePicker,
  ],
  templateUrl: './you-tab.html',
  styleUrl: './you-tab.css',
  host: {
    class: 'mr-you-tab',
  },
})
export class YouTab {
  private readonly plane = inject(DATA_PLANE);
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly presenceStore = inject(PresenceStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });
  private readonly loadFailure = inject(LoadFailure);
  private readonly roomIdToken = inject(ROOM_ID, { optional: true }) ?? '';

  protected readonly t = this.paneCopy.text;
  protected readonly common = this.paneCopy.common;

  readonly roomIdInput = input<string | undefined>(undefined);
  readonly active = input<boolean>(true);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly connectPhone = output();
  readonly desktopPairingActiveChange = output<boolean>();
  readonly notice = output<string>();

  private readonly avatarInput = viewChild<ElementRef<HTMLInputElement>>('avatarInput');
  private readonly historyPairing = viewChild(HistoryPairing);
  private readonly leaveBtn = viewChild<ElementRef<HTMLButtonElement>>('leaveBtn');

  protected readonly codeDisclosureOpen = signal(false);
  protected readonly desktopDisclosureOpen = signal(false);
  protected readonly confirmingLeave = signal(false);
  protected readonly actionBusy = signal(false);

  protected readonly roomId = computed(() => this.roomIdInput() ?? this.roomIdToken);
  protected readonly isDesktopBridge = computed(() => this.plane.isLocal);
  protected readonly selfId = computed(() => this.roomStore?.memberId());
  protected readonly ownerId = computed(() => this.roomStore?.ownerId());
  protected readonly currentDeviceId = computed(() => this.roomStore?.deviceId() ?? '');
  protected readonly isHost = computed(() => this.roomStore?.isHost() ?? false);
  protected readonly members = computed(() => this.roomStore?.members() ?? []);
  protected readonly devices = computed(() => this.roomStore?.devices() ?? []);
  protected readonly settings = computed(() => this.roomStore?.settings());
  protected readonly connectedIds = computed(() => new Set(this.presenceStore?.connected() ?? []));

  protected readonly selfMember = computed(() =>
    this.members().find(m => m.id === this.selfId())
  );

  protected readonly avatarView = computed(() => {
    const id = this.selfId() ?? '';
    const urls = this.avatarUrls();
    const avatarUrl = id && Object.prototype.hasOwnProperty.call(urls, id) ? urls[id] : undefined;
    return toMemberView(this.selfMember(), this.selfMember()?.name ?? '', avatarUrl);
  });

  protected readonly busy = computed(
    () => this.actionBusy() || (this.roomStore?.busy() ?? false) || (this.commands?.busy() ?? false)
  );

  protected readonly ownDevices = computed(() => {
    const id = this.selfId();
    return id ? this.devices().filter(d => d.memberId === id) : [];
  });

  protected readonly ownAgentCount = computed(() => {
    const id = this.selfId();
    return id ? this.members().filter(m => m.role === 'agent' && m.operatorId === id).length : 0;
  });

  protected readonly canSelfApproveDevices = computed(
    () => this.isHost() || !(this.settings()?.hostApprovesDevices ?? false)
  );

  protected readonly confirmLeaveMessage = computed(() => {
    const you = this.t().roomDetails.you;
    const count = this.ownAgentCount();
    return count > 0
      ? this.paneCopy.plural(you.confirmLeaveRoomWithAgents, count)
      : you.confirmLeaveRoom;
  });

  constructor() {
    let firstSync = true;
    effect(() => {
      const open = this.desktopDisclosureOpen();
      if (firstSync) {
        firstSync = false;
        return;
      }
      untracked(() => {
        this.desktopPairingActiveChange.emit(open);
      });
    });
  }

  protected openChoosePicture(): void {
    this.avatarInput()?.nativeElement.click();
  }

  protected async onAvatarPicked(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file || !this.selfId()) return;
    await this.runAction(async () => {
      // The picture's code loads only when one is picked; if it cannot be fetched, the page says so.
      const helper = await import('./avatar-upload').catch((error: unknown) => {
        this.loadFailure.fromChunk(error);
        return null;
      });
      if (!helper) return;
      const avatar = await helper.compressAvatarFile(file, this.t().roomDetails.you);
      await this.commands?.run(this.roomId(), 'profile', { avatar });
      this.emitNotice(this.t().roomDetails.members.pictureUpdated);
    });
  }

  protected async removePicture(): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.run(this.roomId(), 'profile', { avatar: null });
      this.emitNotice(this.t().roomDetails.members.pictureRemoved);
    });
  }

  protected openCodeLink(): void {
    this.codeDisclosureOpen.set(true);
    afterNextRender(
      () => {
        this.historyPairing()?.focusInput();
      },
      { injector: this.injector }
    );
  }

  protected onHistoryApproved(message: string): void {
    this.emitNotice(message);
  }

  protected onHistoryFailed(message: string): void {
    this.roomStore?.setError(message);
  }

  protected deviceRowTitle(label: string, id: string): string {
    return this.paneCopy.format(this.t().roomDetails.you.deviceRowTitle, {
      label,
      suffix: this.deviceSuffix(id),
    });
  }

  protected deviceStateLabel(id: string): string {
    const you = this.t().roomDetails.you;
    if (id === this.currentDeviceId()) return you.thisDevice;
    return this.connectedIds().has(id) ? you.connected : you.offline;
  }

  protected removeDeviceAriaLabel(label: string, id: string): string {
    return this.paneCopy.format(this.t().roomDetails.you.removeDeviceAriaLabel, {
      label,
      suffix: this.deviceSuffix(id),
    });
  }

  protected async removeDevice(deviceId: string): Promise<void> {
    await this.runAction(async () => {
      await this.commands?.run(this.roomId(), 'remove', { deviceId });
    });
  }

  protected async onConfirmLeaveRoom(): Promise<void> {
    const selfId = this.selfId();
    if (!selfId) return;
    this.confirmingLeave.set(false);
    await this.runAction(async () => {
      await this.commands?.removeMember(this.roomId(), selfId);
      this.emitNotice(this.t().roomDetails.you.leftRoomNotice);
    });
  }

  protected onCancelLeave(): void {
    this.confirmingLeave.set(false);
    afterNextRender(
      () => {
        this.leaveBtn()?.nativeElement.focus({ preventScroll: true });
      },
      { injector: this.injector }
    );
  }

  private deviceSuffix(id: string): string {
    return id.slice(-6).toUpperCase();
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
