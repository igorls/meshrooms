import { Component, Signal, computed, effect, inject, input, linkedSignal, output, signal } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { ReactionEmoji } from '@domain/browser/reactions';
import { shortThreadLabel } from '@domain/browser/work-threads';
import type { Task } from '@domain/collab';
import { repoRef, type Block, type Inline } from '@domain/markdown';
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
import { buildAttachmentViews } from './attachment-views';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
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
import { RoomImages } from '../room-images';
import { Tooltip } from '../../../ui/tooltip/tooltip';

/** Something an outcome produced, linked from its text: a pull request, an issue, a commit, or another page. */
export interface OutcomeEvidence {
  readonly href: string;
  readonly kind: 'pr' | 'issue' | 'commit' | 'link';
  readonly label: string;
}

const LINK_RE = /https?:\/\/[^\s<>()"'`]+/g;
const MAX_EVIDENCE = 5;

/** The links an outcome's text carries, as evidence chips: forge pull requests, issues and commits named as such. */
export type FoundEvidence = Omit<OutcomeEvidence, 'label'> & {
  readonly ref: string;
  readonly repoLabel?: string;
};

function collectInlineCommitShas(inlines: readonly Inline[], out: Set<string>): void {
  for (const node of inlines) {
    if (node.type === 'link') {
      const ref = repoRef(node.href);
      if (ref?.kind === 'commit') {
        const at = ref.label.lastIndexOf('@');
        if (at >= 0) out.add(ref.label.slice(at + 1).toLowerCase());
      }
      collectInlineCommitShas(node.children, out);
    } else if (node.type === 'strong' || node.type === 'em') {
      collectInlineCommitShas(node.children, out);
    }
  }
}

/** 7-character lowercase commit SHAs already rendered as rich `repo@sha` chips in `blocks`. */
export function shownCommitShas(blocks: readonly Block[]): ReadonlySet<string> {
  const out = new Set<string>();
  const walk = (list: readonly Block[]): void => {
    for (const block of list) {
      if (block.type === 'paragraph' || block.type === 'heading') {
        collectInlineCommitShas(block.children, out);
      } else if (block.type === 'list') {
        for (const item of block.items) walk(item);
      } else if (block.type === 'quote') {
        walk(block.children);
      } else if (block.type === 'table') {
        for (const cell of block.header) collectInlineCommitShas(cell, out);
        for (const row of block.rows) {
          for (const cell of row) collectInlineCommitShas(cell, out);
        }
      }
    }
  };
  walk(blocks);
  return out;
}

export function outcomeEvidence(
  text: string,
  excludeCommitShas?: ReadonlySet<string>
): readonly FoundEvidence[] {
  const seen = new Set<string>();
  const seenCommits = new Map<string, number>();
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
    if (pr) {
      out.push({ href, kind: 'pr', ref: pr[1] });
    } else if (issue) {
      out.push({ href, kind: 'issue', ref: issue[1] });
    } else if (commit) {
      const sha = commit[1].slice(0, 7).toLowerCase();
      if (excludeCommitShas?.has(sha)) continue;
      const forge = repoRef(href);
      const repoLabel = forge?.kind === 'commit' ? forge.label : undefined;
      const existingIdx = seenCommits.get(sha);
      if (existingIdx !== undefined) {
        if (repoLabel && !out[existingIdx]?.repoLabel) {
          out[existingIdx] = { href, kind: 'commit', ref: sha, repoLabel };
        }
        continue;
      }
      seenCommits.set(sha, out.length);
      out.push(repoLabel ? { href, kind: 'commit', ref: sha, repoLabel } : { href, kind: 'commit', ref: sha });
    } else {
      out.push({ href, kind: 'link', ref: url.host });
    }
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
  imports: [AgentMark, Avatar, Attachments, Button, Icon, Markdown, ReactionChip, TimeAgo, Tooltip],
  templateUrl: './outcome-card.html',
  styleUrl: './outcome-card.css',
})
export class OutcomeCard {
  private readonly copy = inject(Copy);
  private readonly avatarUrls = inject(RoomAvatarUrls, { optional: true });
  private readonly roomImages = inject(RoomImages, { optional: true });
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
  readonly tasks = input<readonly Task[]>([]);

  readonly openThread = output<string>();
  readonly openTask = output<string>();
  readonly react = output<{ readonly messageId: string; readonly emoji: ReactionEmoji }>();
  readonly fetchFile = output<string>();

  private readonly acquiredAvatarUrl = signal<Signal<string | null> | null>(null);

  protected readonly domId = computed(() => {
    const r = this.row();
    return r.isCanonical ? `message-${r.id}` : `message-${r.deviceId.slice(0, 12)}-${r.id}`;
  });

  /** The agent app's mark beside the author's name, when the app is one Meshrooms knows. */
  protected readonly harnessMark = computed(() => agentMarkFor(this.row().harnessLabel));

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
    const shownShas = shownCommitShas(this.shownBlocks());
    return outcomeEvidence(this.row().text, shownShas).map(e => ({
      href: e.href,
      kind: e.kind,
      label:
        e.kind === 'pr' ? this.copy.format(rows.outcomeEvidencePr, { n: e.ref })
        : e.kind === 'issue' ? this.copy.format(rows.outcomeEvidenceIssue, { n: e.ref })
        : e.kind === 'commit' ? (e.repoLabel ?? this.copy.format(rows.outcomeEvidenceCommit, { sha: e.ref }))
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
    return buildAttachmentViews({
      attachments: r.attachments,
      files: this.files(),
      evicted: this.evicted(),
      connectedCount: this.connectedCount(),
      isLocal: r.receipts.isLocal,
      copy: this.text().rows,
      format: (template, params) => this.copy.format(template, params),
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

  protected onOpenImage(image: AttachmentView): void {
    const { id, at, ownDevice } = this.row();
    const author = ownDevice ? this.text().rows.youSubject : this.authorLabel();
    this.roomImages?.openMessage({ id, at, author }, image.ref.id, this.attachmentItems());
  }

  protected onFetchAttachment(item: AttachmentView): void {
    this.fetchFile.emit(item.ref.sha256);
  }
}
