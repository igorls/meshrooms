import { DOCUMENT } from '@angular/common';
import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import { Combobox, ComboboxPopup, ComboboxWidget } from '@angular/aria/combobox';
import { Listbox, Option } from '@angular/aria/listbox';
import { Component, ElementRef, computed, effect, inject, input, model, signal, viewChild } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { Icon } from '../icon/icon';
import { Popover, type PopoverDismissal } from '../popover/popover';
import type { SelectOption } from './select.model';

@Component({
  selector: 'mr-select',
  imports: [
    CdkOverlayOrigin,
    Popover,
    Combobox,
    ComboboxPopup,
    ComboboxWidget,
    Listbox,
    Option,
    Icon,
  ],
  templateUrl: './select.html',
  styleUrl: './select.css',
})
export class Select<T = string> {
  private readonly doc = inject(DOCUMENT);
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');

  readonly options = input.required<readonly SelectOption<T>[]>();
  readonly value = model<T | null>(null);
  readonly ariaLabel = input<string | null>(null);
  readonly placeholder = input<string | null>(null);
  readonly disabled = input<boolean>(false);
  readonly size = input<'regular' | 'compact'>('regular');

  private readonly triggerEl = viewChild<ElementRef<HTMLElement>>('triggerEl');
  private closedByOutsideClick = false;
  private wasExpanded = false;

  protected readonly expanded = signal(false);
  protected readonly popupMinWidth = signal<number>(0);

  constructor() {
    effect(() => {
      if (this.expanded()) {
        this.wasExpanded = true;
        this.closedByOutsideClick = false;
        const width = this.triggerEl()?.nativeElement.getBoundingClientRect().width ?? 0;
        this.popupMinWidth.set(Math.ceil(width));
      } else if (this.wasExpanded) {
        // However the list closed, the keyboard stays on the select unless the person clicked somewhere else.
        this.wasExpanded = false;
        if (!this.closedByOutsideClick) {
          this.restoreFocusIfDropped();
        }
        this.closedByOutsideClick = false;
      }
    });
  }

  protected readonly selectedLabel = computed(() => {
    const current = this.value();
    const match = this.options().find(opt => opt.value === current);
    return match?.label ?? this.placeholder() ?? this.text().select.placeholder;
  });

  protected readonly selectedValues = computed<readonly T[]>(() => {
    const current = this.value();
    return current === null || current === undefined ? [] : [current];
  });

  protected onSelection(values: readonly T[]): void {
    const picked = values[0];
    if (picked !== undefined) {
      this.value.set(picked);
      this.expanded.set(false);
      this.restoreFocusIfDropped();
    }
  }

  protected onDismissed(reason: PopoverDismissal): void {
    if (!this.expanded()) return;
    this.closedByOutsideClick = reason === 'outside';
    this.expanded.set(false);
  }

  private restoreFocusIfDropped(): void {
    const trigger = this.triggerEl()?.nativeElement;
    if (!trigger) return;
    const active = this.doc.activeElement;
    if (!active || active === this.doc.body || active.closest('.mr-select__popup')) {
      trigger.focus({ preventScroll: true });
    }
  }
}
