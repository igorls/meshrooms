import { Component, Signal, computed, effect, inject, input, linkedSignal, output, signal } from '@angular/core';
import { IMAGE_TYPES, displayKind } from '@domain/browser/files';
import type { BrowserMember } from '@domain/browser/protocol';
import type { ReactionEmoji } from '@domain/browser/reactions';
import { shortThreadLabel } from '@domain/browser/work-threads';
import type { Participant } from '@domain/room';
import type {
  FilesDelta,
  MessageRowView,
  ReactionChipView,
} from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { ThreadStore } from '../../../state/room/thread-store';
import { Attachments } from '../../../ui/attachments/attachments';
import type { AttachmentView } from '../../../ui/attachments/attachments.model';
import { Avatar } from '../../../ui/avatar/avatar';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Markdown } from '../../../ui/markdown/markdown';
import { ReactionSeen } from '../../../state/prefs/reaction-seen';
import { ReactionChip, type ReactionOwed } from '../../../ui/reaction-chip/reaction-chip';
import { reactionLandings } from '../../../ui/reaction-chip/reaction-landings';
import { TimeAgo } from '../../../ui/time-ago/time-ago';
import { reactionsOwed } from './reaction-owed';
import { RoomAvatarUrls } from './room-avatar-urls';

/** Something an outcome produced, linked from its text: a pull request, an issue, a commit, or another page. */
export interface OutcomeEvidence {
  readonly href: string;
  readonly kind: 'pr' | 'issue' | 'commit' | 'link';
  readonly label: string;
}

const LINK_RE = /https?:\/\/[^\s<>()"'`]+/g;
const MAX_EVIDENCE = 5;

/** The links an outcome's text carries, as evidence chips: forge pull requests, issues and commits named as such. */
export type FoundEvidence = Omit<OutcomeEvidence, 'label'> & { readonly ref: string };

export function outcomeEvidence(text: string): readonly FoundEvidence[] {
  const seen = new Set<string>();
  const out: FoundEvidence[] = [];
  for (const raw of text.match(LINK_RE) ?? []) {
    const href = raw.replace(/[.,;:!?]+$/, '');
    if (seen.has(href)) continue;
    seen.add(href);
    let url: URL;
    try { url = new URL(href); } catch { continue; }
    const pr = /\/(?:pull|merge_requests)\/(\d+)/.exec(url.pathname);
    const issue = /\/issues\/(\d+)/.exec(url.pathname);
    const commit = /\/commits?\/([0-9a-f]{7,40})/i.exec(url.pathname);
    if (pr) out.push({ href, kind: 'pr', ref: pr[1] });
    else if (issue) out.push({ href, kind: 'issue', ref: issue[1] });
    else if (commit) out.push({ href, kind: 'commit', ref: commit[1].slice(0, 7) });
    else out.push({ href, kind: 'link', ref: url.host });
    if (out.length === MAX_EVIDENCE) break;
  }
  return out;
}

/** Over this many non-blank lines, the card shows its first paragraph and the report opens on request. */
const SHORT_REPORT_LINES = 4;

interface OutcomeReactionView {
  readonly chip: ReactionChipView;
  readonly count: number;
  readonly mine: boolean;
  readonly owed: readonly ReactionOwed[];
  readonly tooltip: string;
  readonly ariaLabel: string;
}

@Component({
  selector: 'mr-outcome-card',
  imports: [Avatar, Attachments, Button, Icon, Markdown, ReactionChip, TimeAgo],
  templateUrl: './outcome-card.html',
  styleUrl: './outcome-card.css',
})
export class OutcomeCard {
  private readonly copy = inject(Copy);
  private readonly avatarUrls = inject(RoomAvatarUrls, { optional: true });
  private readonly threadStore = inject(ThreadStore, { optional: true });

  protected readonly text = this.copy.select('room');

  readonly row = input.required<MessageRowView>();
  readonly roomId = input<string>('');
  readonly posInSet = input<number | null>(null);
  readonly setSize = input<number | null>(null);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly participants = input<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly admitted = input<boolean>(true);
  readonly busy = input<boolean>(false);
  readonly highlighted = input<boolean>(false);
  readonly highlightQuery = input<string>('');
  readonly connectedCount = input<number>(0);
  readonly files = input<FilesDelta['files']>({});
  readonly evicted = input<ReadonlySet<string>>(new Set());

  readonly openThread = output<string>();
  readonly react = output<{ readonly messageId: string; readonly emoji: ReactionEmoji }>();
  readonly fetchFile = output<string>();

  private readonly acquiredAvatarUrl = signal<Signal<string | null> | null>(null);

  protected readonly domId = computed(() => {
    const r = this.row();
    return r.isCanonical ? `message-${r.id}` : `message-${r.deviceId.slice(0, 12)}-${r.id}`;
  });

  protected readonly authorLabel = computed(() => {
    const r = this.row();
    return r.authorKnown && r.authorName ? r.authorName : this.text().rows.formerMember;
  });

  protected readonly workLabel = computed(() => {
    const r = this.row();
    const ctx = r.threadContext;
    if (ctx?.rootLabel) return ctx.rootLabel;
    if (r.threadId) {
      return this.copy.format(this.text().rows.threadMissingRoot, {
        label: shortThreadLabel(r.threadId),
      });
    }
    return this.text().rows.threadOutcome;
  });

  protected readonly ariaLabel = computed(() =>
    this.copy.format(this.text().rows.outcomeCardAriaLabel, {
      work: this.workLabel(),
      author: this.authorLabel(),
    })
  );

  /** Whether the whole report shows, after Show full report. */
  protected readonly expanded = signal(false);

  protected readonly reportLines = computed(
    () => this.row().text.split('\n').filter(line => line.trim()).length
  );

  /** Long reports lead with their first paragraph (the headline); the rest opens in place. */
  protected readonly long = computed(
    () => this.row().blocks.length > 1 && this.reportLines() > SHORT_REPORT_LINES
  );

  protected readonly shownBlocks = computed(() => {
    const blocks = this.row().blocks;
    return this.long() && !this.expanded() && !this.highlightQuery() ? blocks.slice(0, 1) : blocks;
  });

  protected readonly evidence = computed<readonly OutcomeEvidence[]>(() => {
    const rows = this.text().rows;
    return outcomeEvidence(this.row().text).map(e => ({
      href: e.href,
      kind: e.kind,
      label:
        e.kind === 'pr' ? this.copy.format(rows.outcomeEvidencePr, { n: e.ref })
        : e.kind === 'issue' ? this.copy.format(rows.outcomeEvidenceIssue, { n: e.ref })
        : e.kind === 'commit' ? this.copy.format(rows.outcomeEvidenceCommit, { sha: e.ref })
        : this.copy.format(rows.outcomeEvidenceLink, { host: e.ref }),
    }));
  });

  protected readonly showFullLabel = computed(() =>
    this.copy.plural(this.text().rows.outcomeShowFull, this.reportLines())
  );

  protected readonly avatarMember = computed<MemberView>(() => {
    const r = this.row();
    const urlSig = this.acquiredAvatarUrl();
    return {
      id: r.memberId,
      name: this.authorLabel(),
      role: r.authorRole,
      avatarHash: r.authorAvatar,
      avatarUrl: urlSig ? urlSig() : null,
    };
  });

  protected readonly threadCount = computed(() => {
    const tid = this.row().threadId;
    if (!tid) return 0;
    return this.threadStore?.summaryFor(tid)?.count ?? this.row().threadSummary?.count ?? 0;
  });

  protected readonly viewThreadLabel = computed(() => {
    const count = this.threadCount();
    if (count > 0) {
      return this.copy.plural(this.text().rows.outcomeViewThread, count);
    }
    return this.text().rows.outcomeOpenThread;
  });

  protected readonly canOpenThread = computed(() => {
    const ctx = this.row().threadContext;
    return Boolean(this.row().threadId && ctx?.kind !== 'unknown');
  });

  protected readonly attachmentItems = computed<readonly AttachmentView[]>(() => {
    const r = this.row();
    if (r.attachments.length === 0) return [];
    const fileMap = this.files();
    const evictedSet = this.evicted();
    const connected = this.connectedCount();
    const copy = this.text().rows;

    return r.attachments.map(ref => {
      const view = Object.hasOwn(fileMap, ref.sha256) ? fileMap[ref.sha256] : undefined;
      const isImg = IMAGE_TYPES.includes(ref.type);
      if (view?.url) {
        return {
          ref,
          status: 'ready',
          displayKind: displayKind(ref, view.type),
          url: view.url,
        };
      }
      const transfer = view?.transfer;
      if (transfer?.state === 'fetching') {
        const pct = transfer.size > 0 ? Math.floor((transfer.received * 100) / transfer.size) : 0;
        return {
          ref,
          status: 'fetching',
          displayKind: isImg ? 'image' : 'file',
          note:
            transfer.received > 0
              ? this.copy.format(copy.attachmentReceiving, { pct })
              : copy.attachmentFetching,
        };
      }
      if (transfer?.state === 'damaged') {
        return {
          ref,
          status: 'damaged',
          displayKind: isImg ? 'image' : 'file',
          note: copy.attachmentDamaged,
        };
      }
      if (transfer?.state === 'waiting') {
        return {
          ref,
          status: 'waiting',
          displayKind: isImg ? 'image' : 'file',
          note: connected > 0 ? copy.attachmentFetching : copy.attachmentWaitingOffline,
        };
      }
      if (evictedSet.has(ref.sha256)) {
        return {
          ref,
          status: 'unavailable',
          displayKind: isImg ? 'image' : 'file',
          note: r.receipts.isLocal ? copy.attachmentEvictedLocal : copy.attachmentEvictedBrowser,
        };
      }
      return {
        ref,
        status: 'on-demand',
        displayKind: isImg ? 'image' : 'file',
      };
    });
  });

  private readonly reactionSeen = inject(ReactionSeen);
  private readonly landings = linkedSignal({ source: this.row, computation: reactionLandings });

  protected readonly reactionButtons = computed<readonly OutcomeReactionView[]>(() => {
    const r = this.row();
    if (r.reactions.length === 0) return [];
    const vId = this.viewerId();
    const rows = this.text().rows;
    const members = this.members();
    const memberMap = new Map(members.map(m => [m.id, m.name]));
    const landings = this.landings();
    const roomId = this.roomId();

    return r.reactions.map(chip => {
      const names = chip.memberIds
        .map(id => (vId && id === vId ? rows.you : memberMap.get(id) ?? rows.formerMember))
        .join(', ');
      const count = chip.memberIds.length;
      return {
        chip,
        count,
        mine: chip.reacted,
        owed: reactionsOwed({
          roomId,
          message: r,
          chip,
          landing: landings.get(chip.emoji),
          members,
          viewerId: vId,
          seen: this.reactionSeen,
        }),
        tooltip: names,
        ariaLabel: this.copy.format(
          chip.reacted ? rows.reactChipAriaRemove : rows.reactChipAriaAdd,
          { emoji: chip.emoji, count }
        ),
      };
    });
  });

  constructor() {
    effect(onCleanup => {
      const r = this.row();
      const rId = this.roomId();
      if (!r.authorAvatar || !rId || !this.avatarUrls) {
        this.acquiredAvatarUrl.set(null);
        return;
      }
      const sig = this.avatarUrls.acquire(rId, r.memberId, r.authorAvatar);
      this.acquiredAvatarUrl.set(sig);
      const memberId = r.memberId;
      const hash = r.authorAvatar;
      onCleanup(() => {
        this.avatarUrls?.release(rId, memberId, hash);
      });
    });
  }

  protected onOpenThread(): void {
    const tid = this.row().threadId;
    if (tid) this.openThread.emit(tid);
  }

  protected onToggleReaction(emoji: ReactionEmoji): void {
    this.react.emit({ messageId: this.row().id, emoji });
  }

  /** The reader has now seen these land; this device will not play them again. */
  protected onReactionsLanded(emoji: ReactionEmoji, landed: readonly ReactionOwed[]): void {
    const row = this.row();
    const others = landed.filter(o => !o.self).map(o => o.memberId);
    this.reactionSeen.mark(this.roomId(), row.id, row.at, emoji, others);
  }

  protected onFetchAttachment(item: AttachmentView): void {
    this.fetchFile.emit(item.ref.sha256);
  }
}
