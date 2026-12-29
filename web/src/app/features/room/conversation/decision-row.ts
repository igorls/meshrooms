import {
  Component,
  Directive,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { closingAt, isTied } from '@domain/browser/decision-rules';
import { decisionTaskTitle, voteOptionIds, type Decision, type DecisionOption } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import { parseMarkdown } from '@domain/markdown';
import type { Participant } from '@domain/room';
import type { TimelineRowView, TopicCuratedView } from '../../../data-plane/protocol.model';
import { Clock } from '../../../platform/clock';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { Avatar } from '../../../ui/avatar/avatar';
import type { MemberView } from '../../../ui/avatar/avatar.model';
import { Button } from '../../../ui/button/button';
import { Check } from '../../../ui/check/check';
import { Markdown, splitHighlightSpans, type HighlightSpan } from '../../../ui/markdown/markdown';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicBadge } from '../topics/topics';
import { ThreadPill } from './thread-pill';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export type DecisionRowData = Extract<TimelineRowView, { readonly kind: 'decision' }>;

interface OptionItem {
  readonly option: DecisionOption;
  readonly count: number;
  readonly share: number;
  readonly chosen: boolean;
  readonly selected: boolean;
  readonly winner: boolean;
  readonly title: string;
  readonly voters: readonly {
    readonly memberId: string;
    readonly member: MemberView;
    readonly tooltip: string;
  }[];
}

function toDecision(row: DecisionRowData): Decision {
  return {
    key: row.decisionKey,
    id: row.id,
    question: row.question,
    context: row.context,
    mode: row.mode,
    ...(row.multiSelect ? { multiSelect: true } : {}),
    options: [...row.options],
    askAgents: typeof row.askAgents === 'boolean' ? row.askAgents : [...row.askAgents],
    closesAt: row.closesAt,
    ...(row.roomClosesAt !== undefined ? { roomClosesAt: row.roomClosesAt } : {}),
    ...(row.votesNeeded !== undefined ? { votesNeeded: row.votesNeeded } : {}),
    ...(row.settlesAt !== undefined ? { settlesAt: row.settlesAt } : {}),
    state: row.state,
    ...(row.outcome ? { outcome: row.outcome } : {}),
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: row.revision,
    votes: [...row.votes],
    tally: row.tally,
    settled: row.settled,
    verified: row.verified,
    uncounted: row.uncounted,
  };
}

@Directive({
  selector: '[mrDecisionShare]',
})
export class DecisionShareBar {
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly mrDecisionShare = input.required<number>();

  constructor() {
    effect(() => {
      this.el.nativeElement.style.setProperty('--share', String(this.mrDecisionShare()));
    });
  }
}

@Component({
  selector: 'mr-decision-row',
  imports: [Avatar, Button, Check, DecisionShareBar, Markdown, ThreadPill, TopicBadge, Tooltip],
  templateUrl: './decision-row.html',
  styleUrl: './decision-row.css',
})
export class DecisionRow {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly decisionsStore = inject(DecisionsStore);
  private readonly boardStore = inject(BoardStore);
  /** Absent outside a room page, as in tests. */
  protected readonly topics = inject(TopicStore, { optional: true });
  /** The row's topic, unless the conversation already shows only that topic. */
  protected readonly shownTopic = computed(() => {
    const tag = this.row().topicTag;
    return tag && tag !== this.topics?.activeTopic() ? tag : null;
  });

  protected readonly text = this.copy.select('room');

  private readonly reasonInput = viewChild<ElementRef<HTMLInputElement>>('reasonInput');
  private readonly optionInput = viewChild<ElementRef<HTMLInputElement>>('optionInput');

  readonly row = input.required<DecisionRowData>();
  readonly viewerId = input<string | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly participants = input<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>([]);
  readonly issueRepository = input<string | undefined>(undefined);
  readonly highlighted = input<boolean>(false);
  readonly highlightQuery = input<string>('');
  readonly idBase = input<string>('decision');
  readonly admitted = input<boolean>(true);
  readonly undoPending = input<boolean>(false);

  readonly taskCreated = output<string>();
  readonly openThread = output<string>();
  readonly undoTopic = output<Pick<TopicCuratedView, 'scope' | 'key'>>();

  protected readonly panel = signal<'none' | 'reason' | 'option'>('none');
  protected readonly commentDraft = signal('');
  protected readonly newOptionDraft = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  private readonly memberMap = computed(() => {
    const map = new Map<string, BrowserMember>();
    for (const m of this.members()) map.set(m.id, m);
    return map;
  });

  protected readonly isOpen = computed(() => this.row().state === 'open');

  protected readonly mine = computed(() => {
    const vId = this.viewerId();
    return vId ? this.row().votes.find(v => v.memberId === vId) : undefined;
  });

  protected readonly isMultiSelect = computed(() => this.row().multiSelect === true);

  protected readonly mineOptionIds = computed<readonly string[]>(() => {
    const v = this.mine();
    return v ? voteOptionIds(v) : [];
  });

  private readonly mineVoteSignature = computed(
    () => `${this.row().decisionKey}:${this.mineOptionIds().join(',')}`
  );

  protected readonly selectedIds = linkedSignal<string, readonly string[]>({
    source: this.mineVoteSignature,
    computation: () => [...this.mineOptionIds()],
  });

  protected readonly canCastMultiVote = computed(() => {
    const sel = this.selectedIds();
    const mine = this.mineOptionIds();
    return sel.length > 0 && (sel.length !== mine.length || sel.some((id, i) => id !== mine[i]));
  });

  protected readonly canClearMultiVote = computed(
    () => this.mineOptionIds().length > 0 || this.selectedIds().length > 0
  );

  protected readonly viewerIsAgent = computed(() => {
    const vId = this.viewerId();
    return vId ? this.memberMap().get(vId)?.role === 'agent' : false;
  });

  protected readonly canUndoTopic = computed(() => {
    const vId = this.viewerId();
    if (!vId || !this.admitted() || !this.row().topicCurated) return false;
    const viewer = this.memberMap().get(vId);
    return viewer ? (viewer.role ?? 'human') === 'human' : false;
  });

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

  protected readonly domId = computed(() => `${this.idBase()}-${this.row().decisionKey}`);

  protected readonly ariaLabel = computed(() =>
    this.copy.format(this.text().rows.decisionAriaLabel, { question: this.row().question })
  );

  protected readonly kindLabel = computed(() =>
    this.row().mode === 'plan-review'
      ? this.text().rows.decisionKindPlan
      : this.text().rows.decisionKindChoice
  );

  protected readonly creatorName = computed(() => {
    const r = this.row();
    const vId = this.viewerId();
    if (vId && r.createdBy === vId) return this.text().rows.you;
    return r.creatorKnown && r.creatorName ? r.creatorName : this.text().rows.formerMember;
  });

  protected readonly askedByPrefix = computed(() => {
    const tpl = this.text().rows.decisionAskedBy;
    const idx = tpl.indexOf('{author}');
    return idx >= 0 ? tpl.slice(0, idx) : tpl;
  });

  protected readonly askedBySuffix = computed(() => {
    const tpl = this.text().rows.decisionAskedBy;
    const idx = tpl.indexOf('{author}');
    return idx >= 0 ? tpl.slice(idx + '{author}'.length) : '';
  });

  protected readonly stateLabel = computed(() => {
    const d = this.row();
    const summary = this.summaryText();
    const closes = d.state === 'open' ? closingAt(d) : null;
    if (closes !== null) {
      return `${summary} · ${this.formatTimeLeft(closes, this.clock.minute())}`;
    }
    return summary;
  });

  protected readonly questionSpans = computed<readonly HighlightSpan[]>(() =>
    splitHighlightSpans(this.row().question, this.highlightQuery())
  );

  protected readonly contextBlocks = computed(() => {
    const ctx = this.row().context;
    if (!ctx) return [];
    return parseMarkdown(ctx, { issueRepository: this.issueRepository() });
  });

  protected readonly optionItems = computed<readonly OptionItem[]>(() => {
    const d = this.row();
    const r = this.text().rows;
    const mMap = this.memberMap();
    const people = d.votes.filter(v => v.counts && voteOptionIds(v).length > 0);
    const most = Math.max(1, ...d.options.map(o => d.tally.tally[o.id] ?? 0));
    const winners = d.state === 'closed' && d.verified ? new Set(d.tally.optionIds) : new Set<string>();
    const mineIds = this.mineOptionIds();
    const isMulti = this.isMultiSelect();
    const selectedSet = new Set(isMulti && this.isOpen() ? this.selectedIds() : mineIds);
    const isAgent = this.viewerIsAgent();

    return d.options.map(option => {
      const count = d.tally.tally[option.id] ?? 0;
      const chosen = mineIds.includes(option.id);
      const selected = selectedSet.has(option.id);
      const voters = people
        .filter(v => voteOptionIds(v).includes(option.id))
        .map(v => {
          const m = mMap.get(v.memberId);
          const name = this.nameOf(v.memberId);
          return {
            memberId: v.memberId,
            member: {
              id: v.memberId,
              name,
              role: m?.role ?? 'human',
              avatarHash: m?.avatar ?? null,
            },
            tooltip: v.comment ? `${name}: ${v.comment}` : name,
          };
        });
      return {
        option,
        count,
        share: count / most,
        chosen,
        selected,
        winner: winners.has(option.id),
        title: isAgent
          ? r.decisionOpenTitleAgent
          : selected
            ? r.decisionVoteTitleChosen
            : r.decisionVoteTitle,
        voters,
      };
    });
  });

  protected readonly adviceVotes = computed(() =>
    this.row()
      .votes.filter(v => !v.counts && voteOptionIds(v).length > 0)
      .map(v => {
        const m = this.memberMap().get(v.memberId);
        const name = this.nameOf(v.memberId);
        return {
          ...v,
          name,
          optionLabel: voteOptionIds(v).map(id => this.optionLabel(id)).join(', '),
          member: {
            id: v.memberId,
            name,
            role: m?.role ?? 'agent',
            avatarHash: m?.avatar ?? null,
          } satisfies MemberView,
        };
      })
  );

  protected readonly peopleReasons = computed(() =>
    this.row()
      .votes.filter(v => v.counts && voteOptionIds(v).length > 0 && Boolean(v.comment))
      .map(v => ({
        memberId: v.memberId,
        name: this.nameOf(v.memberId),
        optionLabel: voteOptionIds(v).map(id => this.optionLabel(id)).join(', '),
        comment: v.comment,
      }))
  );

  protected readonly uncountedNote = computed(() => {
    const count = this.row().uncounted;
    if (this.row().state !== 'closed' || count <= 0) return '';
    return this.copy.plural(this.text().rows.decisionUncounted, count);
  });

  protected readonly canTurnIntoTask = computed(() => {
    const d = this.row();
    return (
      d.state === 'closed' &&
      d.verified &&
      d.tally.result === 'decided' &&
      d.turnedIntoTaskId === null
    );
  });

  protected toggleReasonPanel(): void {
    if (this.panel() === 'reason') {
      this.panel.set('none');
      return;
    }
    const existing = this.mine()?.comment;
    if (!this.commentDraft() && existing) {
      this.commentDraft.set(existing);
    }
    this.panel.set('reason');
    afterNextRender(() => {
      this.reasonInput()?.nativeElement.focus();
    });
  }

  protected toggleOptionPanel(): void {
    if (this.panel() === 'option') {
      this.panel.set('none');
      return;
    }
    this.panel.set('option');
    afterNextRender(() => {
      this.optionInput()?.nativeElement.focus();
    });
  }

  protected vote(optionId: string, chosen: boolean): void {
    if (!this.isOpen() || this.busy() || !this.viewerId()) return;
    if (!this.isMultiSelect()) {
      void this.runAction(() =>
        this.decisionsStore.vote(toDecision(this.row()), chosen ? null : optionId, this.commentDraft())
      );
      return;
    }
    this.selectedIds.update(curr => {
      const next = new Set(curr);
      if (next.has(optionId)) next.delete(optionId);
      else next.add(optionId);
      return this.row().options.map(o => o.id).filter(id => next.has(id));
    });
  }

  protected castMultiVote(): void {
    if (!this.isOpen() || this.busy() || !this.viewerId() || !this.canCastMultiVote()) return;
    const ids = this.selectedIds();
    void this.runAction(() =>
      this.decisionsStore.vote(toDecision(this.row()), ids, this.commentDraft())
    );
  }

  protected clearMultiVote(): void {
    if (!this.isOpen() || this.busy() || !this.viewerId()) return;
    if (this.mineOptionIds().length > 0) {
      void this.runAction(() =>
        this.decisionsStore.vote(toDecision(this.row()), [], this.commentDraft())
      );
    }
    this.selectedIds.set([]);
  }

  protected saveReason(event: SubmitEvent): void {
    event.preventDefault();
    const choice = this.mineOptionIds();
    if (choice.length === 0 || this.busy()) return;
    void this.runAction(async () => {
      await this.decisionsStore.vote(
        toDecision(this.row()),
        this.isMultiSelect() ? choice : choice[0],
        this.commentDraft()
      );
      this.panel.set('none');
    });
  }

  protected addOption(event: SubmitEvent): void {
    event.preventDefault();
    const label = this.newOptionDraft().trim();
    if (!label || this.busy()) return;
    void this.runAction(async () => {
      await this.decisionsStore.reviseDecision(toDecision(this.row()), { addOption: label });
      this.newOptionDraft.set('');
      this.panel.set('none');
    });
  }

  protected closeNow(): void {
    if (this.busy()) return;
    void this.runAction(() =>
      this.decisionsStore.reviseDecision(toDecision(this.row()), { close: true })
    );
  }

  protected withdraw(): void {
    if (this.busy()) return;
    void this.runAction(() =>
      this.decisionsStore.reviseDecision(toDecision(this.row()), { withdraw: true })
    );
  }

  protected turnIntoTask(): void {
    if (this.busy() || !this.canTurnIntoTask()) return;
    const d = this.row();
    const winner = d.tally.optionIds[0];
    const chosen = this.optionLabel(winner);
    const title = decisionTaskTitle(d.question, chosen, 120);
    const notes = `Decided in the room: ${d.question}\nOutcome: ${chosen} (${String(d.tally.tally[winner] ?? 0)} of ${String(d.tally.voters)} votes from people)`;
    void this.runAction(async () => {
      await this.boardStore.changeTask({ title, notes: notes.slice(0, 2000) });
      this.taskCreated.emit(d.decisionKey);
    });
  }

  protected onReasonInput(event: Event): void {
    this.commentDraft.set((event.target as HTMLInputElement).value);
  }

  protected onOptionInput(event: Event): void {
    this.newOptionDraft.set((event.target as HTMLInputElement).value);
  }

  private async runAction(work: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await work();
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    } finally {
      this.busy.set(false);
    }
  }

  private nameOf(memberId: string): string {
    return this.memberMap().get(memberId)?.name || this.text().rows.formerMember;
  }

  private optionLabel(id: string | null | undefined): string {
    if (!id) return this.text().rows.decisionFallbackOption;
    return this.row().options.find(o => o.id === id)?.label ?? this.text().rows.decisionFallbackOption;
  }

  private summaryText(): string {
    const d = this.row();
    const r = this.text().rows;
    if (d.state === 'withdrawn') return r.decisionStateWithdrawn;
    if (d.state === 'closed' && !d.verified) return r.decisionSummaryChecking;
    if (d.state === 'closed') {
      if (d.tally.result === 'decided') {
        return this.copy.format(r.decisionSummaryDecided, {
          option: this.optionLabel(d.tally.optionIds[0]),
        });
      }
      if (d.tally.result === 'draw') {
        return this.copy.format(r.decisionSummaryDraw, {
          options: d.tally.optionIds.map(id => this.optionLabel(id)).join(', '),
        });
      }
      return r.decisionSummaryNoVotes;
    }
    if (isTied(d)) return r.decisionSummaryTied;
    if (d.votesNeeded !== undefined && d.tally.voters < d.votesNeeded) {
      return this.copy.plural(r.decisionSummaryNeeded, d.votesNeeded, { voters: d.tally.voters });
    }
    return this.copy.plural(r.decisionSummaryVoted, d.tally.people, {
      voters: d.tally.voters,
    });
  }

  private formatTimeLeft(closesAt: number, now: number): string {
    const r = this.text().rows;
    const minutes = Math.ceil((closesAt - now) / 60_000);
    if (minutes <= 0) return r.decisionClosingSoon;
    if (minutes < 60) return this.copy.format(r.decisionTimeLeftMinutes, { n: minutes });
    const hours = Math.round(minutes / 60);
    if (hours < 48) return this.copy.format(r.decisionTimeLeftHours, { n: hours });
    return this.copy.format(r.decisionTimeLeftDays, { n: Math.round(hours / 24) });
  }
}
