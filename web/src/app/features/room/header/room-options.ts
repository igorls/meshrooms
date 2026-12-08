import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { cleanDisplayName } from '@domain/browser/protocol';
import { MAX_ROOM_TITLE } from '@domain/browser/rename-state';
import type { DetailsTab } from '@domain/browser/work-stream';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { RoomStore } from '../../../state/room/room-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import type { IconName } from '../../../ui/icon/icons';

interface DetailsLink {
  readonly tab: DetailsTab;
  readonly icon: IconName;
  readonly label: string;
}

/**
 * What the room's name opens: the name (and, for the host, renaming the room), then the parts of Room details about
 * the room. Its code loads apart from the room's, the first time the name is pressed (see RoomTitle).
 */
@Component({
  selector: 'mr-room-options',
  imports: [Button, Icon],
  templateUrl: './room-options.html',
  styleUrl: './room-options.css',
})
export class RoomOptions {
  private readonly injector = inject(Injector);
  private readonly copy = inject(Copy);
  private readonly errors = inject(ErrorCopy);
  private readonly sidePanel = inject(SidePanelStore);
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly commands = inject(RoomCommands, { optional: true });

  protected readonly text = this.copy.select('room');
  protected readonly common = this.copy.select('common');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');

  /** The room has its new name: the panel closes. */
  readonly saved = output();
  /** A part of Room details was picked: the panel closes, and the side panel opens on it. */
  readonly left = output();

  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');
  private readonly renameBtn = viewChild<ElementRef<HTMLButtonElement>>('renameBtn');

  protected readonly editing = signal(false);
  protected readonly draft = signal('');
  /** Read by RoomTitle: the panel stays open while the new name is on its way. */
  readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly maxLen = MAX_ROOM_TITLE;
  protected readonly isHost = computed(() => this.roomStore?.isHost() ?? false);
  protected readonly canRename = computed(() => this.isHost() && !!this.commands);

  protected readonly hint = computed(() =>
    this.copy.format(this.text().header.renameRoomHint, { max: MAX_ROOM_TITLE })
  );
  protected readonly renameAria = computed(() =>
    this.copy.format(this.text().header.renameRoomAria, { title: this.title() })
  );

  protected readonly links = computed<readonly DetailsLink[]>(() => {
    const h = this.text().header;
    return [
      { tab: 'members', icon: 'people', label: h.openMembers },
      { tab: 'shared', icon: 'attach', label: h.openShared },
      { tab: 'rules', icon: 'shield', label: h.openRules },
      { tab: 'you', icon: 'person', label: h.openYou },
    ];
  });

  protected startEditing(): void {
    this.draft.set(this.title());
    this.error.set(null);
    this.editing.set(true);
    afterNextRender(
      () => {
        const el = this.nameInput()?.nativeElement;
        el?.focus({ preventScroll: true });
        el?.select();
      },
      { injector: this.injector }
    );
  }

  protected cancelEditing(): void {
    this.stopEditing();
    afterNextRender(() => this.renameBtn()?.nativeElement.focus({ preventScroll: true }), {
      injector: this.injector,
    });
  }

  protected onDraftInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
    if (this.error()) this.error.set(null);
  }

  /** Escape in the field leaves the field, not the panel. */
  protected onFieldEscape(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    if (!this.saving()) this.cancelEditing();
  }

  protected async save(event: Event): Promise<void> {
    event.preventDefault();
    if (this.saving() || !this.commands) return;
    const h = this.text().header;
    const title = cleanDisplayName(this.draft());
    const problem = !title
      ? h.renameRoomEmpty
      : title.length > MAX_ROOM_TITLE
        ? this.copy.format(h.renameRoomTooLong, { max: MAX_ROOM_TITLE })
        : null;
    if (problem) {
      this.error.set(problem);
      this.nameInput()?.nativeElement.focus({ preventScroll: true });
      return;
    }
    if (title === this.title()) {
      this.cancelEditing();
      return;
    }
    this.saving.set(true);
    this.error.set(null);
    try {
      // The conversation says so, with a line where it happened: no notice on top of it.
      await this.commands.updateSettings(this.roomId(), { title });
      this.saving.set(false);
      this.saved.emit();
    } catch (error) {
      this.saving.set(false);
      this.error.set(this.errors.messageFor(error, h.renameRoomFailed));
      afterNextRender(() => this.nameInput()?.nativeElement.focus({ preventScroll: true }), {
        injector: this.injector,
      });
    }
  }

  protected openDetails(tab: DetailsTab): void {
    this.left.emit();
    this.stopEditing();
    this.sidePanel.openDetails(tab, 'details');
  }

  /** Back to the name as it is: when the panel closes, it opens again on that. */
  stopEditing(): void {
    this.editing.set(false);
    this.error.set(null);
  }
}
