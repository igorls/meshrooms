import { Component, computed, inject, input, model } from '@angular/core';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { AgentStripCopy } from './agent-strip-copy';

@Component({
  selector: 'mr-zoom-switch',
  imports: [SegmentedToggle],
  templateUrl: './zoom-switch.html',
  styleUrl: './zoom-switch.css',
  host: {
    class: 'mr-zoom-switch',
    '[attr.title]': 'activeTitle()',
  },
})
export class ZoomSwitch {
  private readonly stripCopy = inject(AgentStripCopy);

  protected readonly t = this.stripCopy.text;

  readonly value = model.required<TimelineZoom>();
  readonly compact = input<boolean>(false);
  /** "Outcomes" / "All" at the full size, where the strip is too tight for the long labels. */
  readonly shortLabels = input<boolean>(false);

  protected readonly options = computed<readonly SegmentedToggleOption<TimelineZoom>[]>(() => {
    const z = this.t().zoom;
    const isCompact = this.compact() || this.shortLabels();
    return [
      { value: 'focused', label: isCompact ? z.focusedCompact : z.focusedFull },
      { value: 'full', label: isCompact ? z.fullCompact : z.fullFull },
    ];
  });

  protected readonly activeTitle = computed(() => {
    const z = this.t().zoom;
    return this.value() === 'focused' ? z.focusedTitle : z.fullTitle;
  });
}
