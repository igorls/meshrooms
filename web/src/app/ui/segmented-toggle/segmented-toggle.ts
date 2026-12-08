import { Toolbar, ToolbarWidget, ToolbarWidgetGroup } from '@angular/aria/toolbar';
import { Component, computed, input, model } from '@angular/core';
import { Glider } from '../glider/glider';
import { Tooltip } from '../tooltip/tooltip';
import type { SegmentedToggleOption } from './segmented-toggle.model';

export type { SegmentedToggleOption, SegmentedToggleTone } from './segmented-toggle.model';

interface SegmentedToggleItem<T> {
  readonly option: SegmentedToggleOption<T>;
  readonly key: string;
  readonly selected: boolean;
}

@Component({
  selector: 'mr-segmented-toggle',
  imports: [Toolbar, ToolbarWidgetGroup, ToolbarWidget, Glider, Tooltip],
  templateUrl: './segmented-toggle.html',
  styleUrl: './segmented-toggle.css',
})
export class SegmentedToggle<T = string> {
  readonly options = input.required<readonly SegmentedToggleOption<T>[]>();
  readonly value = model.required<T>();
  readonly ariaLabel = input.required<string>();
  readonly groupLabel = input.required<string>();
  readonly glider = input<boolean>(false);
  readonly compact = input<boolean>(false);
  readonly wrap = input<boolean>(false);
  readonly busy = input<boolean>(false);

  protected readonly items = computed<readonly SegmentedToggleItem<T>[]>(() => {
    const current = this.value();
    return this.options().map((option, index) => ({
      option,
      key: typeof option.value === 'string' ? option.value : String(index),
      selected: option.value === current,
    }));
  });

  protected readonly activeIndex = computed(() => {
    const idx = this.items().findIndex(item => item.selected);
    return idx >= 0 ? idx : 0;
  });

  protected select(next: T): void {
    if (next !== this.value()) {
      this.value.set(next);
    }
  }
}
