import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { MAX_OPTIONS, isSteward, voteOptionIds, type Decision, type Vote } from '@domain/browser/decisions';
import { closingAt } from '@domain/browser/decision-rules';
import type { BrowserMember } from '@domain/browser/protocol';
import { parseMarkdown } from '@domain/markdown';
import type { Participant } from '@domain/room';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { Disclosure } from '../../../ui/disclosure/disclosure';
import { Check } from '../../../ui/check/check';
import { Markdown } from '../../../ui/markdown/markdown';
import { DecisionShare } from './decision-share';
import {
  PaneCopy,
  formatDecisionSummary,
  formatTimeLeft,
  toMemberView,
} from '../side-pane/shared/shared';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export interface DecisionVoteEvent {
  readonly optionId: string | null;
  readonly optionIds?: readonly string[];
  readonly comment: string;
}

interface OptionView {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly share: number;
  readonly chosen: boolean;
  readonly selected: boolean;
  readonly winner: boolean;
  readonly tooltip: string;
  readonly voters: readonly {
    readonly memberId: string;
    readonly title: string;
    readonly avatar: MemberView;
  }[];
}

interface AdviceView {
  readonly memberId: string;
  readonly name: string;
  readonly optionLabel: string;
  readonly comment: string;
  readonly avatar: MemberView;
}

interface ReasonView {
  readonly memberId: string;
  readonly name: string;
  readonly optionLabel: string;
  readonly comment: string;
}

@Component({
  selector: 'article[mrDecisionCard]',
  imports: [Avatar, Button, Check, DecisionShare, Disclosure, Markdown, Tooltip],
  templateUrl: './decision-card.html',
  styleUrl: './decision-card.css',
  host: {
    class: 'mr-decision-card',
    '[class.is-closed]': '!isOpen()',
    '[class.is-highlighted]': 'highlight()',
    '[attr.id]': 'domId()',
    '[attr.aria-label]': 'cardAriaLabel()',
  },
})
export class DecisionCard {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);

  protected readonly t = this.paneCopy.text;

  readonly decision = input.required<Decision>();
  readonly viewerId = input<string | undefined>(undefined);
  readonly ownerId = input<string | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly participants = input<readonly Participant[]>([]);
  readonly now = input<number>(Date.now());
  readonly highlight = input<boolean>(false);
  readonly taskCreated = input<boolean>(false);
  readonly busy = input<boolean>(false);
  readonly error = input<string | null>(null);
  readonly idBase = input<string>('decision');
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});

  readonly voted = output<DecisionVoteEvent>();
  readonly optionAdded = output<string>();
  readonly closed = output();
  readonly withdrawn = output();
  readonly toTask = output();

  private readonly reasonInput = viewChild<ElementRef<HTMLInputElement>>('reasonInput');
  private readonly optionInput = viewChild<ElementRef<HTMLInputElement>>('optionInput');

  protected readonly commentDraft = signal('');
  protected readonly optionDraft = signal('');
  protected readonly panel = signal<'none' | 'reason' | 'option'>('none');

  /** Whether a new option is typed here and not added yet. */
  readonly unsent = computed(() => this.optionDraft().trim().length > 0);

  protected readonly domId = computed(() => `${this.idBase()}-${this.decision().key}`);

  protected readonly isOpen = computed(() => this.decision().state === 'open');

  protected readonly cardAriaLabel = computed(() =>
    this.paneCopy.format(this.t().decisions.cardAriaLabel, {
      question: this.decision().question,
    })
  );

  protected readonly kindLabel = computed(() => {
    const dec = this.t().decisions;
    return this.decision().mode === 'plan-review' ? dec.kindPlanReview : dec.kindChoice;
  });

  protected readonly askedByLabel = computed(() => {
    const d = this.decision();
    const dec = this.t().decisions;
    if (d.createdBy === this.viewerId()) return dec.askedByYou;
    return this.paneCopy.format(dec.askedBy, { name: this.nameOf(d.createdBy) });
  });

  protected readonly stateLabel = computed(() => {
    const d = this.decision();
    const summary = formatDecisionSummary(d, this.paneCopy);
    const closes = d.state === 'open' ? closingAt(d) : null;
    if (closes !== null) {
      return `${summary} · ${formatTimeLeft(closes, this.now(), this.paneCopy)}`;
    }
    return summary;
  });

  protected readonly contextBlocks = computed(() => {
    const ctx = this.decision().context;
    return ctx ? parseMarkdown(ctx) : [];
  });

  protected readonly effectiveParticipants = computed<readonly Participant[]>(() => {
    const given = this.participants();
    if (given.length > 0) return given;
    return this.members().map(m => ({
      id: m.id,
      name: m.name,
      role: m.role ?? 'human',
      state: 'remote' as const,
      detail: '',
      ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    }));
  });

  protected readonly mine = computed<Vote | undefined>(() => {
    const viewer = this.viewerId();
    return viewer ? this.decision().votes.find(v => v.memberId === viewer) : undefined;
  });

  protected readonly isMultiSelect = computed(() => this.decision().multiSelect === true);

  protected readonly mineOptionIds = computed<readonly string[]>(() => {
    const v = this.mine();
    return v ? voteOptionIds(v) : [];
  });

  private readonly mineVoteSignature = computed(
    () => `${this.decision().key}:${this.mineOptionIds().join(',')}`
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
    const viewer = this.viewerId();
    return this.members().some(m => m.id === viewer && m.role === 'agent');
  });

  protected readonly canSteward = computed(() =>
    isSteward(
      this.decision(),
      this.viewerId(),
      this.ownerId(),
      this.members().map(m => ({
        id: m.id,
        role: m.role,
        operatorId: m.operatorId,
        ...(m.unconfirmed ? { unconfirmed: true as const } : {}),
      }))
    )
  );

  protected readonly canAddOption = computed(() => {
    const d = this.decision();
    return d.mode === 'choice' && d.options.length < MAX_OPTIONS;
  });

  protected readonly options = computed<readonly OptionView[]>(() => {
    const d = this.decision();
    const dec = this.t().decisions;
    const peopleVotes = d.votes.filter(v => v.counts && voteOptionIds(v).length > 0);
    const most = Math.max(1, ...d.options.map(o => d.tally.tally[o.id] ?? 0));
    const winners = d.state === 'closed' && d.verified ? d.tally.optionIds : [];
    const mineIds = this.mineOptionIds();
    const isMulti = this.isMultiSelect();
    const selectedSet = new Set(isMulti && this.isOpen() ? this.selectedIds() : mineIds);
    const isAgent = this.viewerIsAgent();

    return d.options.map(option => {
      const count = d.tally.tally[option.id] ?? 0;
      const chosen = mineIds.includes(option.id);
      const selected = selectedSet.has(option.id);
      const voters = peopleVotes
        .filter(v => voteOptionIds(v).includes(option.id))
        .map(v => {
          const voterName = this.nameOf(v.memberId);
          return {
            memberId: v.memberId,
            title: v.comment ? `${voterName}: ${v.comment}` : voterName,
            avatar: this.avatarOf(v.memberId),
          };
        });
      return {
        id: option.id,
        label: option.label,
        count,
        share: count / most,
        chosen,
        selected,
        winner: winners.includes(option.id),
        tooltip: isAgent
          ? dec.voteAgentTooltip
          : selected
            ? dec.voteChosenTooltip
            : dec.voteOptionTooltip,
        voters,
      };
    });
  });

  protected readonly adviceList = computed<readonly AdviceView[]>(() => {
    const d = this.decision();
    return d.votes
      .filter(v => !v.counts && voteOptionIds(v).length > 0)
      .map(v => ({
        memberId: v.memberId,
        name: this.nameOf(v.memberId),
        optionLabel: voteOptionIds(v).map(id => this.optionLabel(id)).join(', '),
        comment: v.comment,
        avatar: this.avatarOf(v.memberId),
      }));
  });

  protected readonly reasonsList = computed<readonly ReasonView[]>(() => {
    const d = this.decision();
    return d.votes
      .filter(v => v.counts && voteOptionIds(v).length > 0 && v.comment)
      .map(v => ({
        memberId: v.memberId,
        name: this.nameOf(v.memberId),
        optionLabel: voteOptionIds(v).map(id => this.optionLabel(id)).join(', '),
        comment: v.comment,
      }));
  });

  protected readonly uncountedNote = computed(() => {
    const d = this.decision();
    if (d.state !== 'closed' || d.uncounted <= 0) return '';
    return this.paneCopy.plural(this.t().decisions.uncountedVotes, d.uncounted);
  });

  protected readonly showTurnIntoTask = computed(() => {
    const d = this.decision();
    return (
      !this.isOpen() &&
      d.state === 'closed' &&
      d.verified &&
      d.tally.result === 'decided' &&
      !this.taskCreated()
    );
  });

  protected readonly reasonFieldId = computed(() => `${this.domId()}-comment`);
  protected readonly optionFieldId = computed(() => `${this.domId()}-add-option`);

  protected castVote(option: OptionView): void {
    if (!this.isOpen() || this.busy() || !this.viewerId()) return;
    if (!this.isMultiSelect()) {
      this.voted.emit({
        optionId: option.chosen ? null : option.id,
        comment: this.commentDraft(),
      });
      return;
    }
    this.selectedIds.update(curr => {
      const next = new Set(curr);
      if (next.has(option.id)) next.delete(option.id);
      else next.add(option.id);
      return this.decision().options.map(o => o.id).filter(id => next.has(id));
    });
  }

  protected castMultiVote(): void {
    if (!this.isOpen() || this.busy() || !this.viewerId() || !this.canCastMultiVote()) return;
    const ids = this.selectedIds();
    this.voted.emit({
      optionId: ids[0] ?? null,
      optionIds: ids,
      comment: this.commentDraft(),
    });
  }

  protected clearMultiVote(): void {
    if (!this.isOpen() || this.busy() || !this.viewerId()) return;
    if (this.mineOptionIds().length > 0) {
      this.voted.emit({ optionId: null, optionIds: [], comment: this.commentDraft() });
    }
    this.selectedIds.set([]);
  }

  protected toggleReasonPanel(): void {
    const next = this.panel() === 'reason' ? 'none' : 'reason';
    if (next === 'reason' && !this.commentDraft()) {
      const existing = this.mine()?.comment;
      if (existing) this.commentDraft.set(existing);
    }
    this.panel.set(next);
    if (next === 'reason') {
      afterNextRender(() => {
        this.reasonInput()?.nativeElement.focus({ preventScroll: true });
      }, { injector: this.injector });
    }
  }

  protected toggleOptionPanel(): void {
    const next = this.panel() === 'option' ? 'none' : 'option';
    this.panel.set(next);
    if (next === 'option') {
      afterNextRender(() => {
        this.optionInput()?.nativeElement.focus({ preventScroll: true });
      }, { injector: this.injector });
    }
  }

  protected submitReason(event: Event): void {
    event.preventDefault();
    const choice = this.mineOptionIds();
    if (choice.length === 0 || this.busy()) return;
    this.voted.emit({
      optionId: choice[0],
      ...(this.isMultiSelect() ? { optionIds: choice } : {}),
      comment: this.commentDraft(),
    });
    this.panel.set('none');
  }

  protected submitOption(event: Event): void {
    event.preventDefault();
    const label = this.optionDraft().trim();
    if (!label || this.busy()) return;
    this.optionAdded.emit(label);
    this.optionDraft.set('');
    this.panel.set('none');
  }

  private nameOf(memberId: string): string {
    if (memberId === this.viewerId()) return this.t().thisWork.you;
    return this.members().find(m => m.id === memberId)?.name ?? this.t().thisWork.formerMember;
  }

  private avatarOf(memberId: string): MemberView {
    const member = this.members().find(m => m.id === memberId);
    const url = this.avatarUrls()[memberId];
    return toMemberView(member, this.t().thisWork.formerMember, url);
  }

  private optionLabel(optionId: string | null): string {
    return this.decision().options.find(o => o.id === optionId)?.label ?? this.t().decisions.anOption;
  }
}
