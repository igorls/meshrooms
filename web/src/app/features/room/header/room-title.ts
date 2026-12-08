import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DeferError } from '../../../boot/defer-error';
import { Copy } from '../../../platform/i18n/copy';
import { Icon } from '../../../ui/icon/icon';
import { Popover } from '../../../ui/popover/popover';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import type { RoomOptions as RoomOptionsPanel } from './room-options';
import { RoomOptions } from './room-options';

/**
 * The room's name, and what it opens: the room's own options. The host renames the room here; everyone finds the
 * parts of Room details that are about the room (who is in it, what is shared, its rules, their own settings).
 */
@Component({
  selector: 'mr-room-title',
  imports: [CdkOverlayOrigin, DeferError, Icon, Popover, RoomOptions, Tooltip],
  templateUrl: './room-title.html',
  styleUrl: './room-title.css',
})
export class RoomTitle {
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly copy = inject(Copy);

  protected readonly text = this.copy.select('room');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');

  private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
  /** The panel's contents, once their code has arrived. */
  private readonly options = viewChild<RoomOptionsPanel>('options');
  /** The panel's code could not be fetched: the page says so (LoadFailure), and the name no longer shows it open. */
  private readonly optionsFailed = viewChild(DeferError);

  protected readonly open = signal(false);
  /** A press on the name made while the panel's code is on its way; until it arrives it can be taken back. */
  private pending: AbortController | null = null;

  constructor() {
    effect(() => {
      const failed = !!this.optionsFailed();
      const arrived = !!this.options();
      if (!failed && !arrived) return;
      untracked(() => {
        this.releasePress();
        if (failed) this.open.set(false);
      });
    });
  }

  protected toggle(): void {
    // Its code could not be fetched: the page already offers to reload.
    if (this.optionsFailed()) return;
    if (this.open()) {
      // Pressed again while the panel's code is on its way: it opens once, when it arrives.
      if (this.pending) return;
      this.close();
    } else {
      this.open.set(true);
      if (!this.options()) this.holdPress();
    }
  }

  /** Escape, a press elsewhere or the focus moving on, before the panel arrives, takes the press back. */
  private holdPress(): void {
    const pending = new AbortController();
    this.pending = pending;
    const takeBack = (event: Event): void => {
      if (this.options()) {
        this.releasePress();
        return;
      }
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') return;
      } else if (this.trigger()?.nativeElement.contains(event.target as Node)) {
        return;
      }
      this.releasePress();
      this.open.set(false);
    };
    for (const type of ['keydown', 'pointerdown', 'focusin']) {
      this.doc.addEventListener(type, takeBack, { capture: true, signal: pending.signal });
    }
  }

  private releasePress(): void {
    this.pending?.abort();
    this.pending = null;
  }

  /** The panel is on the page: the keyboard starts on its first control. */
  protected onAttached(): void {
    afterNextRender(
      () => {
        this.panel()?.nativeElement.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true });
      },
      { injector: this.injector }
    );
  }

  /** Close; the focus goes back to the name unless something outside the panel already took it. */
  protected close(): void {
    if (!this.open()) return;
    if (this.options()?.saving()) return;
    const active = this.doc.activeElement;
    const elsewhere = !!active && active !== this.doc.body && !this.panel()?.nativeElement.contains(active);
    this.open.set(false);
    this.options()?.stopEditing();
    if (!elsewhere) this.trigger()?.nativeElement.focus({ preventScroll: true });
  }
}
