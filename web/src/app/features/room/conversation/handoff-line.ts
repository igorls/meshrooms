import { Component, computed, inject, input } from '@angular/core';
import type { TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

export type HandoffLineData = Extract<TimelineRowView, { readonly kind: 'handoff-line' }>;

/**
 * An agent's operator replaced the agent app behind it ("Replace agent"): a divider across the conversation where it
 * happened. The agent itself is the same member before and after, so its messages on either side read as one.
 */
@Component({
  selector: 'mr-handoff-line',
  imports: [TimeAgo],
  templateUrl: './handoff-line.html',
  styleUrl: './handoff-line.css',
})
export class HandoffLine {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<HandoffLineData>();

  protected readonly description = computed(() => {
    const r = this.row();
    const rows = this.text().rows;
    const name = r.memberName ?? rows.handoffAgentFallback;
    if (r.byIsSelf) return this.copy.format(rows.handoffBySelf, { name });
    const actor = r.byKnown && r.byName ? r.byName : rows.formerMember;
    return this.copy.format(rows.handoffByOther, { actor, name });
  });
}
