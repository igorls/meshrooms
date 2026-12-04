import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { Copy } from '../../platform/i18n/copy';
import { scrollIntoNearestContainer } from '../../platform/scroll-into-container';
import { DIALOG_DATA, DIALOG_REF, DialogService, type DialogRef } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { RoomGlyph } from '../../ui/room-glyph/room-glyph';
import { matchesRoomQuery } from './room-monogram';

export interface RoomJumpEntry {
  readonly id: string;
  readonly title: string;
  readonly tone: number;
  /** A short fact beside the title (mentions, join requests, unread), or null. */
  readonly meta: string | null;
  readonly attention: boolean;
  readonly current: boolean;
}

export interface RoomJumpData {
  readonly rooms: readonly RoomJumpEntry[];
  /** Rooms open as full page loads (the desktop app's room windows), not in-app navigation. */
  readonly fullPage: boolean;
}

export function openRoomJumpDialog(dialogs: DialogService, data: RoomJumpData): DialogRef<string | undefined> {
  return dialogs.open<RoomJumpDialog, RoomJumpData, string | undefined>(RoomJumpDialog, {
    data,
    size: 'confirm',
    presentation: 'sheet-compact',
    labelledBy: 'mr-room-jump-title',
  });
}

/** The quick room switcher (⌘K / Ctrl+K): type to filter, arrows to move, Enter to open, Escape to close. */
@Component({
  selector: 'mr-room-jump-dialog',
  imports: [Icon, RoomGlyph],
  templateUrl: './room-jump-dialog.html',
  styleUrl: './room-jump-dialog.css',
})
export class RoomJumpDialog {
  private readonly doc = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly copy = inject(Copy);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly ref = inject<DialogRef<string | undefined>>(DIALOG_REF);
  private readonly data = inject<RoomJumpData>(DIALOG_DATA);

  private readonly queryInput = viewChild<ElementRef<HTMLInputElement>>('queryInput');

  protected readonly text = this.copy.select('common');
  protected readonly query = signal('');

  protected readonly filtered = computed(() => {
    const q = this.query();
    return this.data.rooms.filter(room => matchesRoomQuery(room.title, q));
  });

  /** The highlighted option: back to the first match whenever the matches change. */
  protected readonly active = linkedSignal<readonly RoomJumpEntry[], number>({
    source: this.filtered,
    computation: () => 0,
  });

  protected readonly activeId = computed(() => {
    const room = this.filtered().at(this.active());
    return room ? `mr-room-jump-opt-${room.id}` : null;
  });

  constructor() {
    afterNextRender(() => {
      this.queryInput()?.nativeElement.focus({ preventScroll: true });
    });
    afterRenderEffect({
      write: () => {
        const id = this.activeId();
        if (!id) return;
        const option = this.host.nativeElement.querySelector<HTMLElement>(`[id="${id}"]`);
        if (option) scrollIntoNearestContainer(option);
      },
    });
  }

  protected setQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  protected moveTo(index: number): void {
    this.active.set(index);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const count = this.filtered().length;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (count > 0) this.active.update(i => (i + 1) % count);
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (count > 0) this.active.update(i => (i - 1 + count) % count);
        break;
      case 'Home':
        if (count > 0 && event.ctrlKey) {
          event.preventDefault();
          this.active.set(0);
        }
        break;
      case 'End':
        if (count > 0 && event.ctrlKey) {
          event.preventDefault();
          this.active.set(count - 1);
        }
        break;
      case 'Enter': {
        event.preventDefault();
        const room = this.filtered().at(this.active());
        if (room) this.open(room);
        break;
      }
      default:
        break;
    }
  }

  protected pick(event: MouseEvent, room: RoomJumpEntry): void {
    event.preventDefault();
    this.open(room);
  }

  private open(room: RoomJumpEntry): void {
    this.ref.close(room.id);
    if (room.current) return;
    if (this.data.fullPage) {
      this.doc.location.assign(`/r/${room.id}`);
    } else {
      void this.router.navigate(['/r', room.id]);
    }
  }
}
