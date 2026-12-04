import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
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
import { Copy } from '../../../platform/i18n/copy';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { IdFactory } from '../../../ui/id-factory';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-find-bar',
  imports: [Button, Icon, Tooltip],
  templateUrl: './find-bar.html',
  styleUrl: './find-bar.css',
  host: {
    '(keydown.escape)': 'onHostEscape($event)',
    '(document:keydown.escape)': 'onDocumentEscape($event)',
  },
})
export class FindBar {
  private readonly doc = inject(DOCUMENT);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly copy = inject(Copy);
  private readonly ids = inject(IdFactory);
  private readonly timelineStore = inject(TimelineStore);

  protected readonly text = this.copy.select('room');
  protected readonly inputId = this.ids.next('mr-find-input');

  private readonly inputEl = viewChild.required<ElementRef<HTMLInputElement>>('inputEl');

  /** Bumped by the parent when the bar, already open, should take focus again (Find or Ctrl/Cmd+F once more). */
  readonly focusTick = input<number>(0);
  private seenFocusTick: number | undefined;

  readonly jumpRequested = output<string>();
  readonly closed = output();

  protected readonly query = signal(this.timelineStore.findQuery());

  protected readonly matches = this.timelineStore.findMatches;
  protected readonly matchIndex = this.timelineStore.findIndex;

  protected readonly statusLabel = computed(() => {
    const q = this.query().trim();
    if (!q) return '';
    const total = this.matches().length;
    if (total === 0) return this.text().find.noMatches;
    return this.copy.format(this.text().find.matchCount, {
      current: this.matchIndex() + 1,
      total,
    });
  });

  constructor() {
    afterNextRender(() => {
      this.focusInput();
    });

    // The first value only records where the tick stood when the bar opened; later bumps ask for focus.
    effect(() => {
      const tick = this.focusTick();
      untracked(() => {
        const seen = this.seenFocusTick;
        this.seenFocusTick = tick;
        if (seen !== undefined && tick !== seen) this.focusInput();
      });
    });
  }

  focusInput(): void {
    const el = this.inputEl().nativeElement;
    el.focus();
    el.select();
  }

  protected async onInput(event: Event): Promise<void> {
    const value = (event.target as HTMLInputElement).value;
    this.query.set(value);
    const list = await this.timelineStore.find(value);
    const active = this.timelineStore.activeFindMatch();
    if (active && list.length > 0) {
      this.jumpRequested.emit(active.key);
    } else {
      this.timelineStore.clearHighlight();
    }
  }

  protected clear(): void {
    this.query.set('');
    this.timelineStore.clearFind();
    this.timelineStore.clearHighlight();
    this.inputEl().nativeElement.focus();
  }

  protected onHostEscape(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.close();
  }

  protected onDocumentEscape(event: Event): void {
    if (event.defaultPrevented) return;
    if (this.doc.querySelector('dialog[open], [role="menu"], [role="listbox"]')) return;
    const active = this.doc.activeElement;
    if (
      active === null ||
      active === this.doc.body ||
      active.id === 'browser-main' ||
      this.hostEl.nativeElement.contains(active)
    ) {
      event.preventDefault();
      this.close();
    }
  }

  protected async onKeyDown(event: KeyboardEvent): Promise<void> {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) {
        await this.prev();
      } else {
        await this.next();
      }
    }
  }

  protected async prev(): Promise<void> {
    await this.timelineStore.prevMatch();
    const active = this.timelineStore.activeFindMatch();
    if (active) this.jumpRequested.emit(active.key);
  }

  protected async next(): Promise<void> {
    await this.timelineStore.nextMatch();
    const active = this.timelineStore.activeFindMatch();
    if (active) this.jumpRequested.emit(active.key);
  }

  protected close(): void {
    this.timelineStore.clearFind();
    this.timelineStore.clearHighlight();
    this.closed.emit();
  }
}
