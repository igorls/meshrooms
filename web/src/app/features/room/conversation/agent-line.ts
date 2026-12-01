import { Component, computed, inject, input, output } from '@angular/core';
import type { MessageRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Avatar } from '../../../ui/avatar/avatar';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { TimeAgo } from '../../../ui/time-ago/time-ago';

/** The first sentence of a message, as plain text: markdown marks, code and link targets dropped. */
export function firstSentence(text: string, max = 140): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const end = plain.search(/[.!?:](\s|$)/);
  const sentence = end >= 0 ? plain.slice(0, end + 1) : plain;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/**
 * An agent's message folded to one line in the Humans & Outcomes view: whose agent, its first sentence and when, with
 * Show to read it whole in place. Outcomes, questions for a person and messages for the viewer are never folded.
 */
@Component({
  selector: 'mr-agent-line',
  imports: [Avatar, TimeAgo],
  templateUrl: './agent-line.html',
  styleUrl: './agent-line.css',
})
export class AgentLine {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<MessageRowView>();
  readonly viewerId = input<string | undefined>(undefined);
  /** The row to unfold: its key, and the DOM id the whole message will carry (focus moves there). */
  readonly expand = output<{ readonly key: string; readonly domId: string }>();

  protected readonly author = computed(() => {
    const r = this.row();
    return r.authorKnown && r.authorName ? r.authorName : this.text().rows.formerMember;
  });

  /** Whose agent, as the whole message says it (message-row.ts operatorLabel): "for you" for the viewer's own. */
  protected readonly forOperator = computed(() => {
    const r = this.row();
    if (!r.operatorId) return '';
    const viewer = this.viewerId();
    const op = viewer && r.operatorId === viewer ? this.text().rows.you : r.operatorName || this.text().rows.formerMemberLower;
    return this.copy.format(this.text().rows.forOperator, { operator: op });
  });

  protected onShow(): void {
    const r = this.row();
    this.expand.emit({ key: r.key, domId: r.isCanonical ? `message-${r.id}` : `message-${r.deviceId.slice(0, 12)}-${r.id}` });
  }

  protected readonly snippet = computed(() => {
    const r = this.row();
    const first = firstSentence(r.text);
    if (first) return first;
    return r.attachments.map(a => a.name).join(', ');
  });

  protected readonly member = computed<MemberView>(() => {
    const r = this.row();
    return { id: r.memberId, name: this.author(), role: r.authorRole, avatarHash: r.authorAvatar };
  });

  protected readonly showLabel = computed(() =>
    this.copy.format(this.text().rows.agentLineShowAria, { author: this.author() })
  );
}
