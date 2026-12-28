import { Clipboard } from '@angular/cdk/clipboard';
import { Component, DestroyRef, ElementRef, computed, effect, inject, input, output, signal, viewChild } from '@angular/core';
import { Clock } from '../../platform/clock';
import { Icon } from '../icon/icon';
import { Button } from '../button/button';

const COPIED_MS = 4_000;

@Component({
  selector: 'mr-copy-field',
  imports: [Button, Icon],
  templateUrl: './copy-field.html',
  styleUrl: './copy-field.css',
})
export class CopyField {
  private readonly clipboard = inject(Clipboard);
  private readonly clock = inject(Clock);
  private readonly destroyRef = inject(DestroyRef);
  private readonly inputEl = viewChild<ElementRef<HTMLInputElement>>('fieldInput');

  readonly value = input.required<string>();
  readonly label = input.required<string>();
  readonly copyLabel = input.required<string>();
  readonly copiedLabel = input<string | null>(null);
  readonly masked = input<boolean>(false);
  readonly copied = output();

  private readonly copiedUntil = signal<number | null>(null);
  private releaseClock: (() => void) | null = null;

  protected readonly isCopied = computed(() => {
    const until = this.copiedUntil();
    if (until === null) return false;
    return this.clock.second() < until;
  });

  protected readonly buttonText = computed(() =>
    this.isCopied() ? (this.copiedLabel() ?? this.copyLabel()) : this.copyLabel()
  );

  constructor() {
    effect(() => {
      if (!this.isCopied() && this.releaseClock) {
        this.copiedUntil.set(null);
        this.releaseClock();
        this.releaseClock = null;
      }
    });

    this.destroyRef.onDestroy(() => {
      this.releaseClock?.();
      this.releaseClock = null;
    });
  }

  protected copy(): void {
    const val = this.value();
    const ok = this.clipboard.copy(val);
    if (!ok) {
      const el = this.inputEl()?.nativeElement;
      if (el) {
        el.focus();
        el.select();
      }
      return;
    }
    if (!this.releaseClock) {
      this.releaseClock = this.clock.acquireSecond();
    }
    this.copiedUntil.set(this.clock.second() + COPIED_MS);
    this.copied.emit();
  }
}
