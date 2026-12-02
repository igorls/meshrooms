import { Component, ElementRef, afterNextRender, inject, signal } from '@angular/core';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef, type DialogService } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { CreateRoom } from './create-room';

export interface CreateRoomDialogData {
  /** The person's name where the dialog opens (their name in the open room), to start the form with. */
  readonly name?: string;
}

/** Opens the create-a-room dialog; it resolves with the new room's id, or `undefined` when it was closed. The `home` copy must be loaded. */
export function openCreateRoomDialog(
  dialogs: DialogService,
  data: CreateRoomDialogData = {}
): DialogRef<string | undefined> {
  return dialogs.open<CreateRoomDialog, CreateRoomDialogData, string | undefined>(CreateRoomDialog, {
    data,
    size: 'form',
    presentation: 'sheet-compact',
    labelledBy: 'mr-create-room-title',
  });
}

/** Create a room from anywhere the rail is: the same form as the rooms page, in a dialog (a bottom sheet on a phone). */
@Component({
  selector: 'mr-create-room-dialog',
  imports: [Button, Icon, CreateRoom],
  templateUrl: './create-room-dialog.html',
  styleUrl: './create-room-dialog.css',
})
export class CreateRoomDialog {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly ref = inject<DialogRef<string | undefined>>(DIALOG_REF);
  private readonly copy = inject(Copy);
  private readonly rooms = inject(RoomsStore);
  private readonly prefs = inject(PrefsStore);
  private readonly data = inject<CreateRoomDialogData | undefined>(DIALOG_DATA, { optional: true });

  /** The name to start with: the one in use here, else the one this browser last created a room with. */
  protected readonly name = this.data?.name || this.rooms.name() || this.lastName();
  protected readonly common = this.copy.select('common');
  protected readonly isLocal = inject(DATA_PLANE).isLocal;
  /** What the room service asks for, from what is already known of it, so the form opens at its full height. */
  protected readonly inviteRequired = signal(this.rooms.health()?.inviteRequired === true);
  protected readonly roomService = signal<string | undefined>(this.rooms.health()?.roomService || undefined);

  constructor() {
    void this.rooms
      .refreshHealth()
      .then(health => {
        if (health.inviteRequired === true) this.inviteRequired.set(true);
        if (health.roomService) this.roomService.set(health.roomService);
      })
      .catch(() => undefined);

    // The caret starts in the first field still to fill: the room's name, once the person's own is known.
    afterNextRender(() => {
      const fields = Array.from(this.host.nativeElement.querySelectorAll<HTMLInputElement>('input'));
      (fields.find(field => !field.value) ?? fields.at(0))?.focus({ preventScroll: true });
    });
  }

  private lastName(): string {
    const stored = this.prefs.readLocalPref('display-name');
    return typeof stored === 'string' ? stored : '';
  }

  /** Closing is not leaving a field: a press on the close button must not turn an empty field into an error on the way out. */
  protected keepFocus(event: Event): void {
    event.preventDefault();
  }

  protected close(): void {
    this.ref.close();
  }

  protected onCreated(roomId: string): void {
    this.ref.close(roomId);
  }
}
