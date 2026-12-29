import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { taskFromDecision, type WorkRef } from '@domain/browser/work-pane';
import { formatDecisionKeyThreadId } from '@domain/browser/work-threads';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { CurationUndoScope } from '@domain/browser/topic-curation';
import type { Task } from '@domain/collab';
import type { Participant } from '@domain/room';
import { Button } from '../../../ui/button/button';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import { DecisionCard, type DecisionVoteEvent } from '../decisions/decisions';
import { PaneCopy } from '../side-pane/shared/shared';
import { WorkGlyph } from './work-glyph';
import { WorkThread } from './work-thread';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicBadge } from '../topics/topics';

@Component({
  selector: 'mr-decision-detail',
  imports: [Button, DecisionCard, Tooltip, TopicBadge, WorkGlyph, WorkThread],
  templateUrl: './decision-detail.html',
  styleUrl: './decision-detail.css',
})
export class DecisionDetail {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly t = this.paneCopy.text;
  protected readonly topics = inject(TopicStore, { optional: true });

  readonly decision = input.required<Decision>();
  readonly tasks = input<readonly Task[]>([]);
  readonly decisions = input<readonly Decision[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly ownerId = input<string | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly participants = input<readonly Participant[]>([]);
  readonly now = input<number>(Date.now());
  readonly busy = input<boolean>(false);
  readonly disabled = input<boolean>(false);
  readonly error = input<string | null>(null);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly extraTaskCreated = input<boolean>(false);
  readonly undoPending = input<boolean>(false);

  readonly voted = output<DecisionVoteEvent>();
  readonly optionAdded = output<string>();
  readonly closed = output();
  readonly withdrawn = output();
  readonly toTask = output();
  readonly selectWork = output<WorkRef>();
  readonly showInConversation = output<string>();
  readonly undoTopic = output<{ readonly scope: CurationUndoScope; readonly key: string }>();

  private readonly card = viewChild(DecisionCard);
  private readonly thread = viewChild(WorkThread);

  /** Whether something typed here has not been sent: moving on to other work would lose it. */
  readonly unsent = computed(() => !!this.card()?.unsent() || !!this.thread()?.unsent());

  protected readonly effectiveTopicTag = computed(() => {
    const d = this.decision();
    return this.topics ? this.topics.effectiveTopic('decision', d.key, d.topicTag) : d.topicTag;
  });

  protected readonly topicCurated = computed(() =>
    this.topics?.curatedOf('decision', this.decision().key)
  );

  protected readonly canUndoTopic = computed(() => {
    if (this.disabled() || this.busy() || !this.topicCurated()) return false;
    const id = this.viewerId();
    if (!id) return false;
    return this.members().find(m => m.id === id)?.role !== 'agent';
  });

  protected readonly undoTopicTitle = computed(() => {
    const info = this.topicCurated();
    const tw = this.t().thisWork;
    if (info?.scope === 'merge') {
      return info.byName
        ? this.paneCopy.format(tw.topicUndoMergeTitle, { curator: info.byName })
        : tw.topicUndoMergeTitleFallback;
    }
    return info?.byName
      ? this.paneCopy.format(tw.topicUndoTitle, { curator: info.byName })
      : tw.topicUndoTitleFallback;
  });

  protected readonly undoTopicAria = computed(() => {
    const info = this.topicCurated();
    const tw = this.t().thisWork;
    return info?.byName
      ? this.paneCopy.format(tw.topicUndoAria, { curator: info.byName })
      : tw.topicUndoAriaFallback;
  });

  protected readonly madeTask = computed(
    () => taskFromDecision(this.decision(), [...this.tasks()], [...this.decisions()]) ?? null
  );

  protected readonly hasTaskCreated = computed(
    () => this.extraTaskCreated() || this.madeTask() !== null
  );

  protected readonly threadId = computed(() => formatDecisionKeyThreadId(this.decision().key));

  private lastFocusedKey: string | null = null;

  constructor() {
    effect(() => {
      const key = this.decision().key;
      if (this.lastFocusedKey === key) return;
      this.lastFocusedKey = key;
      afterNextRender(
        () => {
          const title = this.host.nativeElement.querySelector<HTMLElement>('h3');
          if (!title) return;
          title.tabIndex = -1;
          title.focus({ preventScroll: true });
        },
        { injector: this.injector }
      );
    });
  }

  protected openMadeTask(): void {
    const made = this.madeTask();
    if (made) {
      this.selectWork.emit({ kind: 'task', id: made.id });
    }
  }

  protected onUndoTopic(): void {
    const info = this.topicCurated();
    if (!info || !this.canUndoTopic() || this.undoPending()) return;
    this.undoTopic.emit({ scope: info.scope, key: info.key });
  }
}
