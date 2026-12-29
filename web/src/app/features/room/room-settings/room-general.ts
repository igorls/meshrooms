import { Component, ElementRef, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { cleanDisplayName } from '@domain/browser/protocol';
import { MAX_ROOM_TITLE } from '@domain/browser/rename-state';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { Button } from '../../../ui/button/button';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { RoomTonePicker } from '../../shell/shell';
import { PaneCopy } from '../side-pane/shared/shared';
import { SettingsGroup } from './settings-group';

/** Room settings › General: the room's name and color, deleting it, and where what is said in it is kept. */
@Component({
  selector: 'mr-room-general',
  imports: [Button, InlineConfirm, RoomTonePicker, SettingsGroup],
  templateUrl: './room-general.html',
  styleUrl: './room-general.css',
})
export class RoomGeneral {
  private readonly plane = inject(DATA_PLANE);
  private readonly copy = inject(Copy);
  private readonly paneCopy = inject(PaneCopy);
  private readonly errors = inject(ErrorCopy);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });

  protected readonly t = this.paneCopy.text;
  protected readonly room = this.copy.select('room');
  protected readonly common = this.copy.select('common');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');
  readonly notice = output<string>();

  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');

  protected readonly isLocal = this.plane.isLocal;
  protected readonly isHost = computed(() => this.roomStore?.isHost() ?? false);
  /** The host and the room's admins; deleting the room stays with the host. */
  protected readonly canRename = computed(() => this.roomStore?.canManageRoom() ?? false);
  protected readonly maxLen = MAX_ROOM_TITLE;
  protected readonly nameHint = computed(() =>
    this.copy.format(this.room().header.renameRoomHint, { max: MAX_ROOM_TITLE })
  );

  /** What is typed; it follows the room's name again once that changes. */
  protected readonly draft = linkedSignal(() => this.title());
  protected readonly changed = computed(() => cleanDisplayName(this.draft()) !== this.title());
  protected readonly saving = signal(false);
  protected readonly saved = signal(false);
  protected readonly nameError = signal<string | null>(null);

  protected readonly confirmingDelete = signal(false);
  private readonly actionBusy = signal(false);
  protected readonly busy = computed(
    () => this.actionBusy() || (this.roomStore?.busy() ?? false) || (this.commands?.busy() ?? false)
  );
  protected readonly deleteConfirmMessage = computed(() =>
    this.paneCopy.format(this.t().roomSettings.rules.deleteRoomConfirm, { title: this.title() })
  );

  protected onDraftInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
    this.saved.set(false);
    this.nameError.set(null);
  }

  protected async saveName(event: Event): Promise<void> {
    event.preventDefault();
    if (this.saving() || !this.commands || !this.canRename() || !this.changed()) return;
    const h = this.room().header;
    const title = cleanDisplayName(this.draft());
    const problem = !title
      ? h.renameRoomEmpty
      : title.length > MAX_ROOM_TITLE
        ? this.copy.format(h.renameRoomTooLong, { max: MAX_ROOM_TITLE })
        : null;
    if (problem) {
      this.failName(problem);
      return;
    }
    this.saving.set(true);
    this.nameError.set(null);
    try {
      await this.commands.updateSettings(this.roomId(), { title });
      this.saved.set(true);
    } catch (error) {
      this.failName(this.errors.messageFor(error, h.renameRoomFailed));
    } finally {
      this.saving.set(false);
    }
  }

  private failName(message: string): void {
    this.nameError.set(message);
    this.nameInput()?.nativeElement.focus({ preventScroll: true });
  }

  protected async deleteRoom(): Promise<void> {
    if (!this.isHost() || this.actionBusy()) return;
    this.confirmingDelete.set(false);
    this.actionBusy.set(true);
    this.roomStore?.setError(null);
    try {
      await this.commands?.closeRoom(this.roomId());
      const message = this.t().roomSettings.rules.deletedNotice;
      this.roomStore?.setNotice(message);
      this.notice.emit(message);
    } catch (error) {
      this.roomStore?.setError(error);
    } finally {
      this.actionBusy.set(false);
    }
  }
}
