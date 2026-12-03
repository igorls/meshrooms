import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { CanvasCardRef } from '../../../data-plane/canvas-contract';
import { Copy } from '../../../platform/i18n/copy';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { CanvasStore } from './canvas-store';

export interface PickedRoomCard {
  readonly ref: CanvasCardRef;
  readonly title: string;
}

@Component({
  selector: 'mr-canvas-card-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Icon],
  templateUrl: './canvas-card-picker.html',
  styleUrl: './canvas-card-picker.css',
  host: {
    '(keydown.escape)': 'onEscape($event)',
  },
})
export class CanvasCardPicker {
  private readonly copy = inject(Copy);
  private readonly boardStore = inject(BoardStore, { optional: true });
  private readonly decisionsStore = inject(DecisionsStore, { optional: true });
  private readonly canvasStore = inject(CanvasStore);

  private readonly searchInputEl = viewChild<ElementRef<HTMLInputElement>>('searchInput');

  protected readonly t = this.copy.select('canvas');
  protected readonly query = signal('');

  readonly picked = output<PickedRoomCard>();
  readonly closed = output();

  constructor() {
    afterNextRender(() => {
      this.searchInputEl()?.nativeElement.focus({ preventScroll: true });
    });
  }

  protected readonly tasks = computed(() => {
    const q = this.query().trim().toLowerCase();
    return (this.boardStore?.tasks() ?? []).filter(
      task => !q || task.title.toLowerCase().includes(q)
    );
  });

  protected readonly decisions = computed(() => {
    const q = this.query().trim().toLowerCase();
    return (this.decisionsStore?.decisions() ?? []).filter(
      dec => !q || dec.question.toLowerCase().includes(q)
    );
  });

  protected readonly documents = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.canvasStore.documents().filter(
      doc => !doc.deleted && (!q || doc.path.toLowerCase().includes(q))
    );
  });

  protected readonly hasAny = computed(
    () => this.tasks().length > 0 || this.decisions().length > 0 || this.documents().length > 0
  );

  protected onQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  protected onEscape(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.query()) {
      this.query.set('');
      return;
    }
    this.closed.emit();
  }

  protected pick(kind: CanvasCardRef['kind'], id: string, title: string): void {
    this.picked.emit({ ref: { kind, id }, title });
  }
}
