import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import {
  DECISION_WINDOW_MS,
  MESSAGE_WINDOW_MS,
  TASK_WINDOW_MS,
  decisionMark,
  handedIn,
  handedInOf,
  messageMark,
  taskMark,
} from '@domain/browser/attention';
import type { Decision } from '@domain/browser/decisions';
import type { Task } from '@domain/collab';
import { DataBridge } from '../../data-plane/data-bridge';
import type { AttentionCandidate, DataEvent } from '../../data-plane/protocol.model';
import { Clock } from '../../platform/clock';
import { PrefsStore } from '../prefs/prefs-store';
import { ROOM_ID } from './room-context';
import { RoomStore } from './room-store';

export interface AttentionMessageItem {
  readonly id: string;
  readonly memberId: string;
  readonly how: 'mention' | 'reply' | 'needs-human';
  readonly threadId?: string;
}

export interface AttentionState {
  readonly messages: readonly AttentionMessageItem[];
  readonly decisions: readonly Decision[];
  readonly tasks: readonly Task[];
}

@Injectable()
export class AttentionStore {
  private readonly bridge = inject(DataBridge);
  private readonly clock = inject(Clock);
  private readonly prefs = inject(PrefsStore);
  private readonly roomStore = inject(RoomStore);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _candidates = signal<readonly AttentionCandidate[]>([]);
  private readonly _seen = signal<ReadonlySet<string>>(
    this.roomId ? this.prefs.loadAttentionSeen(this.roomId) : new Set()
  );

  readonly candidates = this._candidates.asReadonly();
  readonly seen = this._seen.asReadonly();

  readonly attention = computed<AttentionState>(() => {
    const now = this.clock.minute();
    const seen = this._seen();
    const items = this._candidates();
    const memberId = this.roomStore.memberId();
    const members = this.roomStore.members();
    const viewer = members.find(m => m.id === memberId);

    const messages: AttentionMessageItem[] = [];
    const decisions: Decision[] = [];
    const tasks: Task[] = [];

    for (const item of items) {
      if (item.kind === 'message') {
        if (now - item.at <= MESSAGE_WINDOW_MS && !seen.has(messageMark(item.id))) {
          messages.push({
            id: item.id,
            memberId: item.memberId,
            how: item.how,
            ...(item.threadId ? { threadId: item.threadId } : {}),
          });
        }
      } else if (item.kind === 'decision') {
        const d = item.decision;
        const canAsk = viewer?.role === 'human' && !!memberId;
        if (
          canAsk &&
          d.state === 'open' &&
          !d.votes.some(v => v.memberId === memberId && v.optionId) &&
          (d.closesAt !== null || now - d.createdAt <= DECISION_WINDOW_MS) &&
          !seen.has(decisionMark(d))
        ) {
          decisions.push(d);
        }
      } else {
        const t = item.task;
        if (
          memberId &&
          handedIn(t) &&
          (t.createdBy === memberId || t.assignedBy === memberId)
        ) {
          const back = handedInOf(t);
          if (
            back.by !== memberId &&
            now - Date.parse(back.at) <= TASK_WINDOW_MS &&
            !seen.has(taskMark(t))
          ) {
            tasks.push(t);
          }
        }
      }
    }

    decisions.sort((a, b) => (a.closesAt ?? Infinity) - (b.closesAt ?? Infinity) || a.createdAt - b.createdAt);
    tasks.sort((a, b) => Date.parse(handedInOf(a).at) - Date.parse(handedInOf(b).at));

    return { messages, decisions, tasks };
  });

  readonly count = computed(() => {
    const a = this.attention();
    return a.messages.length + a.decisions.length + a.tasks.length;
  });

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => { this.applyEvents(events); },
      })
    );
  }

  setRoomId(roomId: string): void {
    if (this.roomId === roomId) return;
    this.roomId = roomId;
    this._seen.set(this.prefs.loadAttentionSeen(roomId));
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'attention.candidates' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.items);
      }
    }
  }

  apply(rev: number, items: readonly AttentionCandidate[]): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._candidates.set(items);
  }

  markSeen(marks: readonly string[]): void {
    if (!this.roomId || marks.length === 0) return;
    const next = this.prefs.saveAttentionSeen(this.roomId, this._seen(), marks);
    this._seen.set(next);
  }

  clearAll(): void {
    const a = this.attention();
    this.markSeen([
      ...a.messages.map(m => messageMark(m.id)),
      ...a.decisions.map(decisionMark),
      ...a.tasks.map(taskMark),
    ]);
  }
}
