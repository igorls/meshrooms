import { Component, computed, inject, input, model } from '@angular/core';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { Icon } from '../../../ui/icon/icon';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { AgentStripCopy } from './agent-strip-copy';

@Component({
  selector: 'mr-zoom-switch',
  imports: [Icon, SegmentedToggle],
  templateUrl: './zoom-switch.html',
  styleUrl: './zoom-switch.css',
  host: {
    class: 'mr-zoom-switch',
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
    // The tooltip names the mode as a view first, then says what it shows.
    return [
      {
        value: 'focused',
        label: isCompact ? z.focusedCompact : z.focusedFull,
        tooltip: `${z.focusedView}\n${z.focusedTitle}`,
      },
      { value: 'full', label: isCompact ? z.fullCompact : z.fullFull, tooltip: `${z.fullView}\n${z.fullTitle}` },
    ];
  });
}
