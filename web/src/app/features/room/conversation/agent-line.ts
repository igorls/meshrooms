import { Component, ElementRef, computed, inject, input, output } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { MessageRowView, TopicCuratedView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { TopicStore } from '../../../state/room/topic-store';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Avatar } from '../../../ui/avatar/avatar';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { previewText } from '../../../ui/markdown/message-preview';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { TopicBadge } from '../topics/topics';
import { Tooltip } from '../../../ui/tooltip/tooltip';

/** The first sentence of a message, as plain text: markdown marks, code and link targets dropped. */
export function firstSentence(text: string, max = 140): string {
  const plain = previewText(text).replace(/\s+/g, ' ');
  const end = plain.search(/[.!?](\s|$)/);
  const sentence = end >= 0 ? plain.slice(0, end + 1) : plain;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/** Preserve short reports including qualifications that follow the first sentence. */
export function agentSummary(text: string): string {
  const plain = previewText(text).replace(/\s+/g, ' ');
  return plain.length <= 240 ? plain : firstSentence(text, 220);
}

/**
 * A compact update in the Humans & Outcomes view, with
 * Show to read it whole in place. Outcomes, questions for a person and messages for the viewer are never folded.
 */
@Component({
  selector: 'mr-agent-line',
  imports: [AgentMark, Avatar, Button, Icon, TimeAgo, TopicBadge, Tooltip],
  templateUrl: './agent-line.html',
  styleUrl: './agent-line.css',
  // The whole line unfolds on a click; Show stays the one keyboard and screen-reader control, so no second tab stop.
  host: { '(click)': 'onRowClick($event)' },
})
export class AgentLine {
  private readonly copy = inject(Copy);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly topics = inject(TopicStore, { optional: true });
  protected readonly text = this.copy.select('room');

  readonly row = input.required<MessageRowView>();
  readonly viewerId = input<string | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly admitted = input<boolean>(true);
  readonly busy = input<boolean>(false);
  readonly undoPending = input<boolean>(false);
  /** The line was just folded back from the whole message: it animates in. */
  readonly settling = input<boolean>(false);
  /** The row to unfold: its key, the DOM id the whole message will carry (focus moves there), and the line's height. */
  readonly expand = output<{ readonly key: string; readonly domId: string; readonly fromHeight: number }>();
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

  /** The agent app's mark beside the author's name, when the app is one Meshrooms knows. */
  protected readonly harnessMark = computed(() => agentMarkFor(this.row().harnessLabel));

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

  /** A click anywhere on the line unfolds it, except on its own controls (topic, Undo) or a selection being made. */
  protected onRowClick(event: MouseEvent): void {
    const target = event.target as Element | null;
    if (target?.closest('button, a, mr-topic-badge')) return;
    const selection = globalThis.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim()) return;
    this.onShow();
  }

  protected onShow(): void {
    const r = this.row();
    this.expand.emit({
      key: r.key,
      domId: r.isCanonical ? `message-${r.id}` : `message-${r.deviceId.slice(0, 12)}-${r.id}`,
      fromHeight: this.host.getBoundingClientRect().height,
    });
  }

  protected readonly snippet = computed(() => {
    const r = this.row();
    const first = agentSummary(r.text);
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
