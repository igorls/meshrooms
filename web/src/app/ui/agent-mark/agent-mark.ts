import { Component, computed, input } from '@angular/core';
import { AGENT_MARKS, type AgentMarkId } from './agent-marks';

let markSeq = 0;

/**
 * An agent app's brand mark, in its own colours (single-colour marks take the text colour). Decorative: the app's name
 * is always written beside it. Gradient ids are unique to each instance, so the same mark twice on a page never shares
 * a `url(#id)`.
 */
@Component({
  selector: 'svg[mrAgentMark]',
  templateUrl: './agent-mark.html',
  styleUrl: './agent-mark.css',
  host: {
    'aria-hidden': 'true',
    focusable: 'false',
    '[attr.viewBox]': 'drawn().viewBox',
    '[attr.width]': 'size()',
    '[attr.height]': 'size()',
    '[attr.data-agent-mark]': 'mark()',
  },
})
export class AgentMark {
  readonly mark = input.required<AgentMarkId>();
  readonly size = input<number>(16);

  private readonly uid = `mr-agent-mark-${String(++markSeq)}`;

  protected readonly drawn = computed(() => {
    const art = AGENT_MARKS[this.mark()];
    const ids = art.gradients.map((_, index) => `${this.uid}-${String(index)}`);
    return {
      viewBox: art.viewBox,
      gradients: art.gradients.map((gradient, index) => ({
        ...gradient,
        id: ids[index],
        stops: gradient.stops.map(stop => ({ ...stop, opacity: stop.opacity ?? null })),
      })),
      paths: art.paths.map(path => ({
        d: path.d,
        fill: path.gradient === undefined ? (path.fill ?? 'currentColor') : `url(#${ids[path.gradient]})`,
        rule: path.evenodd ? 'evenodd' : null,
      })),
    };
  });
}
