import { DOCUMENT } from '@angular/common';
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
import { formatBytes } from '@domain/browser/attachments-view';
import { MAX_ATTACHMENT_BYTES } from '@domain/browser/files';
import { Copy } from '../../../platform/i18n/copy';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { FindBar } from './find-bar';
import { Transcript } from './transcript';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-conversation',
  imports: [Button, Icon, FindBar, Transcript, Tooltip],
  templateUrl: './conversation.html',
  styleUrl: './conversation.css',
  host: {
    '(window:keydown)': 'onWindowKeyDown($event)',
    '(dragenter)': 'onDragEnter($event)',
    '(dragover)': 'onDragOver($event)',
    '(dragleave)': 'onDragLeave($event)',
    '(drop)': 'onDrop($event)',
  },
})
export class Conversation {
  private readonly doc = inject(DOCUMENT);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly copy = inject(Copy);
  private readonly roomStore = inject(RoomStore);
  private readonly timelineStore = inject(TimelineStore);

  protected readonly text = this.copy.select('room');

  private readonly transcript = viewChild.required(Transcript);
  private readonly findBtn = viewChild<ElementRef<HTMLButtonElement>>('findBtn');

  readonly roomId = input.required<string>();
  readonly reading = input(true);
  readonly jumpLatestTick = input<number>(0);
  /** Opens Find: picked from the phone's room actions menu, where the Find button over the transcript is not shown. */
  readonly findTrigger = input<HTMLButtonElement>();
  readonly findTick = input<number>(0);
  readonly jumpToKeyRequest = input<{ readonly seq: number; readonly key: string } | null>(null);

  readonly replyRequested = output<string>();
  readonly openTaskRequested = output<string>();
  readonly openThreadRequested = output<string>();
  readonly invitePersonRequested = output();
  readonly connectAgentRequested = output();
  readonly filesDropped = output<readonly File[]>();

  protected readonly findOpen = signal(false);
  protected readonly findFocusTick = signal(0);
  protected readonly dragging = signal(false);
  private dragDepth = 0;

  constructor() {
    effect(() => {
      const tick = this.jumpLatestTick();
      if (tick > 0) {
        untracked(() => {
          void this.jumpToLatest();
        });
      }
    });

    effect(() => {
      if (this.findTick() > 0) {
        untracked(() => {
          if (this.roomStore.admitted()) this.openFind();
        });
      }
    });

    effect(() => {
      const req = this.jumpToKeyRequest();
      if (req?.key) {
        untracked(() => {
          void this.jumpToKey(req.key);
        });
      }
    });
  }

  protected readonly hasAgentActivity = computed(
    () =>
      this.roomStore.members().some(m => m.role === 'agent') ||
      this.timelineStore.keys().some(k => {
        const kind = this.timelineStore.maybeRow(k)?.().kind;
        return kind === 'stack' || kind === 'fold' || kind === 'task-line';
      })
  );

  protected readonly showToolbar = computed(
    () => this.hasAgentActivity() || this.roomStore.admitted()
  );

  protected readonly dropDetailText = computed(() =>
    this.copy.format(this.text().conversation.dropDetail, {
      maxSize: formatBytes(MAX_ATTACHMENT_BYTES),
    })
  );

  /** Opens the find bar with the caret in the field; if it is already open, moves focus back to the field. */
  openFind(): void {
    const wasOpen = this.findOpen();
    this.findOpen.set(true);
    if (wasOpen) this.findFocusTick.update(n => n + 1);
  }

  closeFind(): void {
    const active = this.doc.activeElement;
    const findHost = this.hostEl.nativeElement.querySelector('mr-find-bar');
    const restoreFocus = Boolean(active && findHost?.contains(active));
    this.findOpen.set(false);
    this.timelineStore.clearFind();
    this.timelineStore.clearHighlight();
    if (restoreFocus) {
      afterNextRender(
        () => {
          (this.findTrigger() ?? this.findBtn()?.nativeElement)?.focus();
        },
        { injector: this.injector }
      );
    }
  }

  async jumpToKey(key: string): Promise<boolean> {
    return this.transcript().jumpToKey(key);
  }

  async jumpToLatest(): Promise<void> {
    await this.transcript().jumpToLatest();
  }

  protected onFindJump(key: string): void {
    void this.transcript().jumpToKey(key);
  }

  protected onWindowKeyDown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      if (!this.roomStore.admitted()) return;
      event.preventDefault();
      this.openFind();
      return;
    }
    if (event.key === 'Escape' && this.dragging()) {
      event.preventDefault();
      this.dragDepth = 0;
      this.dragging.set(false);
    }
  }

  protected onDragEnter(event: DragEvent): void {
    if (!this.hasFilesTransfer(event)) return;
    event.preventDefault();
    this.dragDepth += 1;
    this.dragging.set(true);
  }

  protected onDragOver(event: DragEvent): void {
    if (!this.hasFilesTransfer(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  }

  protected onDragLeave(event: DragEvent): void {
    if (!this.dragging()) return;
    event.preventDefault();
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) {
      this.dragging.set(false);
    }
  }

  protected onDrop(event: DragEvent): void {
    if (!this.hasFilesTransfer(event)) return;
    event.preventDefault();
    this.dragDepth = 0;
    this.dragging.set(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0 && this.roomStore.admitted()) {
      this.filesDropped.emit(files);
    }
  }

  private hasFilesTransfer(event: DragEvent): boolean {
    if (!this.roomStore.admitted()) return false;
    const types = event.dataTransfer?.types;
    return !!types && Array.from(types).includes('Files');
  }
}
