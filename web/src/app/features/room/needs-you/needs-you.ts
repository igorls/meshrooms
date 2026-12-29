import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { handedInOf, messageMark, taskMark } from '@domain/browser/attention';
import { isTied } from '@domain/browser/decision-rules';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { AttentionStore, roleVacantMark, type AttentionState } from '../../../state/room/attention-store';
import { RoomStore } from '../../../state/room/room-store';
import { Button } from '../../../ui/button/button';
import { ChipStrip } from '../../../ui/chip-strip/chip-strip';
import { Count } from '../../../ui/count/count';
import { Icon } from '../../../ui/icon/icon';
import { AttentionChip } from './attention-chip';
import { NeedsYouCopy } from './needs-you-copy';
import type { AttentionChipView } from './needs-you.model';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export { AttentionChip } from './attention-chip';
export type { AttentionChipKind, AttentionChipView } from './needs-you.model';

const ANNOUNCE_COOLDOWN_MS = 30_000;
const EMPTY_ATTENTION: AttentionState = { messages: [], decisions: [], tasks: [] };

@Component({
  selector: 'mr-needs-you',
  imports: [AttentionChip, Button, ChipStrip, Count, Icon, Tooltip],
  providers: [NeedsYouCopy],
  templateUrl: './needs-you.html',
  styleUrl: './needs-you.css',
})
export class NeedsYou {
  private readonly attentionStore = inject(AttentionStore, { optional: true });
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly needsYouCopy = inject(NeedsYouCopy);

  protected readonly t = this.needsYouCopy.text;

  readonly attention = input<AttentionState | undefined>(undefined);
  readonly members = input<readonly BrowserMember[] | undefined>(undefined);

  /** The Work panel's first page already lists these beside the conversation: only the announcement is left here. */
  readonly inPanel = input(false);

  readonly openMessage = output<string>();
  readonly openThread = output<string>();
  readonly openDecision = output<Decision>();
  readonly openTask = output<Task>();
  readonly openRoles = output();
  readonly clearAll = output();

  protected readonly announcement = signal('');
  private prevTotal = 0;
  private lastAnnouncedAt = -ANNOUNCE_COOLDOWN_MS;

  protected readonly activeAttention = computed<AttentionState>(() => {
    const explicit = this.attention();
    if (explicit !== undefined) return explicit;
    return this.attentionStore?.attention() ?? EMPTY_ATTENTION;
  });

  protected readonly total = computed(() => {
    const a = this.activeAttention();
    return a.messages.length + a.decisions.length + a.tasks.length + (a.roles?.length ?? 0);
  });

  private readonly memberNames = computed(() => {
    const list = this.members() ?? this.roomStore?.members() ?? [];
    return new Map(list.map(m => [m.id, m.name]));
  });

  protected readonly chips = computed<readonly AttentionChipView[]>(() => {
    const a = this.activeAttention();
    const t = this.t();
    const names = this.memberNames();
    const nameOf = (id: string) => names.get(id) ?? t.formerMember;
    const result: AttentionChipView[] = [];

    const firstMsg = a.messages.at(0);
    if (firstMsg) {
      if (a.messages.length > 1) {
        result.push({
          kind: 'message',
          icon: 'at',
          label: this.needsYouCopy.format(t.messagesMany, { n: a.messages.length }),
          title: this.needsYouCopy.format(t.messagesManyTitle, { n: a.messages.length }),
        });
      } else {
        const sender = nameOf(firstMsg.memberId);
        const labelTpl =
          firstMsg.how === 'needs-human'
            ? t.needsHumanSingle
            : firstMsg.how === 'mention'
              ? t.mentionSingle
              : t.replySingle;
        const titleTpl =
          firstMsg.how === 'needs-human'
            ? t.needsHumanSingleTitle
            : firstMsg.how === 'mention'
              ? t.mentionSingleTitle
              : t.replySingleTitle;
        result.push({
          kind: 'message',
          icon: firstMsg.how === 'needs-human' ? 'alert' : 'at',
          label: this.needsYouCopy.format(labelTpl, { name: sender }),
          title: this.needsYouCopy.format(titleTpl, { name: sender }),
        });
      }
    }

    const firstDecision = a.decisions.at(0);
    if (firstDecision) {
      if (a.decisions.length > 1) {
        result.push({
          kind: 'decision',
          icon: 'vote',
          label: this.needsYouCopy.format(t.decisionsMany, { n: a.decisions.length }),
          title: this.needsYouCopy.format(t.decisionsManyTitle, { n: a.decisions.length }),
        });
      } else {
        const tied = isTied(firstDecision);
        result.push({
          kind: 'decision',
          icon: 'vote',
          label: tied ? t.decisionTiedPrefix : t.decisionSinglePrefix,
          quoted: firstDecision.question,
          title: this.needsYouCopy.format(tied ? t.decisionTied : t.decisionSingle, { question: firstDecision.question }),
        });
      }
    }

    const firstTask = a.tasks.at(0);
    if (firstTask) {
      if (a.tasks.length > 1) {
        result.push({
          kind: 'task',
          icon: 'check',
          label: this.needsYouCopy.format(t.tasksMany, { n: a.tasks.length }),
          title: this.needsYouCopy.format(t.tasksManyTitle, { n: a.tasks.length }),
        });
      } else {
        const finisher = nameOf(handedInOf(firstTask).by);
        const inReview = firstTask.status === 'review';
        result.push({
          kind: 'task',
          icon: 'check',
          label: t.taskSinglePrefix,
          quoted: firstTask.title,
          suffix: this.needsYouCopy.format(inReview ? t.taskSingleReviewBy : t.taskSingleDoneBy, { name: finisher }),
          title: this.needsYouCopy.format(inReview ? t.taskSingleReviewTitle : t.taskSingleTitle, {
            title: firstTask.title,
            name: finisher,
          }),
        });
      }
    }

    if (a.roles?.length) {
      const canManage = this.roomStore?.canManageRoom() ?? true;
      result.push({
        kind: 'role-vacant',
        icon: 'alert',
        label: t.curatorVacant,
        title: canManage ? t.curatorVacantTitle : t.curatorVacantTitleOperator,
      });
    }

    return result;
  });

  constructor() {
    effect(() => {
      const count = this.total();
      const t = this.t();
      if (count === 0) {
        this.prevTotal = 0;
        this.announcement.set('');
        return;
      }
      if (count > this.prevTotal) {
        const now = Date.now();
        if (now - this.lastAnnouncedAt >= ANNOUNCE_COOLDOWN_MS) {
          this.lastAnnouncedAt = now;
          this.announcement.set(this.needsYouCopy.plural(t.announceWaiting, count));
        }
      }
      this.prevTotal = count;
    });
  }

  protected activateChip(kind: AttentionChipView['kind']): void {
    const a = this.activeAttention();
    const useStore = this.attention() === undefined && this.attentionStore !== null;
    if (kind === 'message') {
      const first = a.messages.at(0);
      if (!first) return;
      if (useStore) this.attentionStore.markSeen([messageMark(first.id)]);
      if (first.threadId) {
        this.openThread.emit(first.threadId);
      } else {
        this.openMessage.emit(first.id);
      }
      return;
    }
    if (kind === 'decision') {
      const first = a.decisions.at(0);
      if (!first) return;
      this.openDecision.emit(first);
      return;
    }
    if (kind === 'role-vacant') {
      const first = a.roles?.at(0);
      if (!first) return;
      if (useStore) {
        this.attentionStore.markSeen([
          roleVacantMark(first.role, first.epoch, first.mode, first.pinnedMemberId ?? ''),
        ]);
      }
      this.openRoles.emit();
      return;
    }
    const first = a.tasks.at(0);
    if (!first) return;
    if (useStore) this.attentionStore.markSeen([taskMark(first)]);
    this.openTask.emit(first);
  }

  protected onClearAll(): void {
    if (this.attention() === undefined && this.attentionStore !== null) {
      this.attentionStore.clearAll();
    }
    this.clearAll.emit();
  }
}
