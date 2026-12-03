import { Component, output, signal } from '@angular/core';

/** The side of its trigger a tooltip ended up on, after turning away from an edge with no room. */
export type TooltipSide = 'top' | 'bottom' | 'start' | 'end';

/** What a tooltip draws. Made and filled by the `mrTooltip` directive, never used on its own. */
@Component({
  selector: 'mr-tooltip-bubble',
  templateUrl: './tooltip-bubble.html',
  styleUrl: './tooltip-bubble.css',
  host: {
    '(pointerenter)': 'hovered.emit(true)',
    '(pointerleave)': 'hovered.emit(false)',
  },
})
export class TooltipBubble {
  readonly text = signal('');
  readonly keys = signal('');
  readonly side = signal<TooltipSide>('top');
  /** Shown straight after another tooltip: it appears at once, without the entrance. */
  readonly warm = signal(false);
  readonly leaving = signal(false);

  /** The pointer came onto the tooltip or left it: it stays while the pointer is on it. */
  readonly hovered = output<boolean>();
}
