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
} from '@angular/core';
import { taskFromDecision, type WorkRef } from '@domain/browser/work-pane';
import { formatDecisionKeyThreadId } from '@domain/browser/work-threads';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import type { Participant } from '@domain/room';
import { Button } from '../../../ui/button/button';
import { DecisionCard, type DecisionVoteEvent } from '../decisions/decisions';
import { PaneCopy } from '../side-pane/shared/shared';
import { WorkGlyph } from './work-glyph';
import { WorkThread } from './work-thread';
import { TopicStore } from '../../../state/room/topic-store';
import { TopicBadge } from '../topics/topics';

@Component({
  selector: 'mr-decision-detail',
  imports: [Button, DecisionCard, TopicBadge, WorkGlyph, WorkThread],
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
  readonly error = input<string | null>(null);
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly extraTaskCreated = input<boolean>(false);

  readonly voted = output<DecisionVoteEvent>();
  readonly optionAdded = output<string>();
  readonly closed = output();
  readonly withdrawn = output();
  readonly toTask = output();
  readonly selectWork = output<WorkRef>();
  readonly showInConversation = output<string>();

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
}
