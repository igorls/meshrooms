import { Component, computed, inject, input, output } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { PinnedActionKind, StackPreviewView, TimelineRowView } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor, type AgentMarkId } from '../../../ui/agent-mark/agent-marks';
import { AvatarStack } from '../../../ui/avatar-stack/avatar-stack';
import { Button } from '../../../ui/button/button';
import { splitHighlightSpans, type HighlightSpan } from '../../../ui/markdown/markdown';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export type StackRowData = Extract<TimelineRowView, { readonly kind: 'stack' }>;

interface PinnedActionEntry {
  readonly key: string;
  readonly kind: PinnedActionKind;
  readonly messageKey: string;
  readonly authorName: string;
  /** The author's agent app mark; null when the app is unknown. */
  readonly mark: AgentMarkId | null;
  readonly badgeLabel: string;
  readonly openAria: string;
  readonly spans: readonly HighlightSpan[];
}

/** A collapsed routine burst keeps one quiet line of jump chips only while it is this short. */
export const STACK_INLINE_CHIPS_MAX = 3;

@Component({
  selector: 'mr-response-stack',
  imports: [AgentMark, AvatarStack, Button, TimeAgo, Tooltip],
  templateUrl: './response-stack.html',
  styleUrl: './response-stack.css',
})
export class ResponseStackRow {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  readonly row = input.required<StackRowData>();
  readonly members = input<readonly BrowserMember[]>([]);
  readonly highlightQuery = input<string>('');

  readonly toggled = output<string>();
  readonly openMessage = output<string>();

  /** Every author, in order; the avatar stack shows the first four and a +N count. */
  protected readonly avatars = computed<readonly MemberView[]>(() => {
    const memberMap = new Map(this.members().map(m => [m.id, m]));
    const fallbackName = this.text().rows.formerMember;
    return this.row().authors.map(a => {
      const m = memberMap.get(a.memberId);
      return {
        id: a.memberId,
        name: m?.name ?? a.name ?? fallbackName,
        role: m?.role ?? 'agent',
        avatarHash: m?.avatar ?? null,
      };
    });
  });

  /**
   * Collapsed, a burst shows at most one extra layer: its highlighted messages when it has any,
   * otherwise a single line of jump chips while it is short. Expanded, the replies themselves are
   * in the timeline below, so the card is just its summary row.
   */
  protected readonly showPins = computed(
    () => !this.row().expanded && this.row().pinnedActions.length > 0
  );

  protected readonly pinnedEntries = computed<readonly PinnedActionEntry[]>(() => {
    const query = this.highlightQuery();
    const fallback = this.text().rows.formerMember;
    const harnessOf = new Map(this.members().map(m => [m.id, m.harness]));
    return this.row().pinnedActions.map(pin => ({
      key: `${pin.messageKey}:${pin.kind}`,
      kind: pin.kind,
      messageKey: pin.messageKey,
      authorName: pin.authorName || fallback,
      mark: agentMarkFor(harnessOf.get(pin.memberId)),
      badgeLabel: this.pinBadgeLabel(pin.kind),
      openAria: this.pinOpenAria(pin.authorName),
      spans: splitHighlightSpans(pin.snippet, query),
    }));
  });

  protected readonly showChips = computed(() => {
    const row = this.row();
    return (
      !row.expanded &&
      row.pinnedActions.length === 0 &&
      row.jumpChips.length > 0 &&
      row.jumpChips.length <= STACK_INLINE_CHIPS_MAX
    );
  });

  protected readonly namesSummary = computed(() => {
    const authors = this.row().authors;
    const fallback = this.text().rows.formerMember;
    const names = authors.map(a => (a.authorKnown && a.name ? a.name : fallback));
    if (names.length <= 3) {
      return names.join(', ');
    }
    return this.copy.format(this.text().rows.stackAuthorsMore, {
      names: names.slice(0, 3).join(', '),
      more: names.length - 3,
    });
  });

  protected readonly ariaLabel = computed(() =>
    this.copy.plural(this.text().rows.stackAriaLabel, this.row().liveCount, {
      authors: this.namesSummary(),
    })
  );

  protected readonly titleText = computed(() =>
    this.copy.plural(this.text().rows.stackTitle, this.row().liveCount)
  );

  protected readonly filesSummary = computed(() => {
    const n = this.row().attachmentCount;
    if (n <= 0) return '';
    return this.copy.plural(this.text().rows.stackFilesCount, n);
  });

  protected readonly moreNotesLabel = computed(() => {
    const n = this.row().hiddenPinnedCount;
    if (n <= 0) return '';
    return this.copy.plural(this.text().rows.stackMoreNotes, n);
  });

  protected pinBadgeLabel(kind: PinnedActionKind): string {
    const kinds = this.text().rows.pinKinds;
    const kindText =
      kind === 'mention-you'
        ? kinds.mentionYou
        : kind === 'blocker'
          ? kinds.blocker
          : kind === 'approval'
            ? kinds.approval
            : kind === 'review-ready'
              ? kinds.reviewReady
              : kind === 'question'
                ? kinds.question
                : kinds.addressed;
    return this.copy.format(this.text().rows.stackPinBadge, { kind: kindText });
  }

  protected previewText(preview: StackPreviewView, maxLen = 120): string {
    const r = this.text().rows;
    let raw: string;
    if (preview.retracted) {
      raw = r.messageDeleted;
    } else if (!preview.snippet && preview.attachmentNames.length > 0) {
      raw = this.copy.format(r.sharedPreview, { names: preview.attachmentNames.join(', ') });
    } else {
      raw = preview.snippet;
    }
    if (raw.length <= maxLen) return raw;
    return `${raw.slice(0, maxLen - 1).trimEnd()}\u2026`;
  }

  protected pinOpenAria(authorName: string | null): string {
    return this.copy.format(this.text().rows.stackPinOpenAria, {
      author: authorName || this.text().rows.formerMember,
    });
  }
}
