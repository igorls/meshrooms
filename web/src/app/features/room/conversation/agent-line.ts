import { Component, computed, inject, input, output } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { MessageRowView, TopicCuratedView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TopicStore } from '../../../state/room/topic-store';
import { Avatar } from '../../../ui/avatar/avatar';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { Button } from '../../../ui/button/button';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { TopicBadge } from '../topics/topics';
import { Tooltip } from '../../../ui/tooltip/tooltip';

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
  imports: [Avatar, Button, TimeAgo, TopicBadge, Tooltip],
  templateUrl: './agent-line.html',
  styleUrl: './agent-line.css',
})
export class AgentLine {
  private readonly copy = inject(Copy);
  protected readonly topics = inject(TopicStore, { optional: true });
  protected readonly text = this.copy.select('room');

  readonly row = input.required<MessageRowView>();
  readonly viewerId = input<string | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly admitted = input<boolean>(true);
  readonly busy = input<boolean>(false);
  readonly undoPending = input<boolean>(false);
  /** The row to unfold: its key, and the DOM id the whole message will carry (focus moves there). */
  readonly expand = output<{ readonly key: string; readonly domId: string }>();
  readonly undoTopic = output<Pick<TopicCuratedView, 'scope' | 'key'>>();

  protected readonly shownTopic = computed(() => {
    const tag = this.row().topicTag;
    return tag && tag !== this.topics?.activeTopic() ? tag : null;
  });

  protected readonly viewerIsHuman = computed(() => {
    const vId = this.viewerId();
    if (!vId) return false;
    const viewer = this.members().find(m => m.id === vId);
    return viewer ? (viewer.role ?? 'human') === 'human' : false;
  });

  protected readonly canUndoTopic = computed(() =>
    Boolean(this.row().topicCurated && !this.row().retracted && this.admitted() && this.viewerIsHuman())
  );

  protected readonly undoTopicTitle = computed(() => {
    const curated = this.row().topicCurated;
    const rows = this.text().rows;
    if (curated?.scope === 'merge') {
      return curated.byName
        ? this.copy.format(rows.topicUndoMergeTitle, { curator: curated.byName })
        : rows.topicUndoMergeTitleFallback;
    }
    return curated?.byName
      ? this.copy.format(rows.topicUndoTitle, { curator: curated.byName })
      : rows.topicUndoTitleFallback;
  });

  protected readonly undoTopicAria = computed(() => {
    const curated = this.row().topicCurated;
    const rows = this.text().rows;
    return curated?.byName
      ? this.copy.format(rows.topicUndoAria, { curator: curated.byName })
      : rows.topicUndoAriaFallback;
  });

  protected onUndoTopic(): void {
    if (this.busy() || this.undoPending()) return;
    const curated = this.row().topicCurated;
    if (curated) this.undoTopic.emit({ scope: curated.scope, key: curated.key });
  }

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
