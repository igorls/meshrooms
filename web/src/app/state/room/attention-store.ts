import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import {
  MESSAGE_WINDOW_MS,
  TASK_WINDOW_MS,
  decisionMark,
  handedIn,
  handedInOf,
  messageMark,
  stillAsks,
  taskMark,
} from '@domain/browser/attention';
import { deadlineOf } from '@domain/browser/decision-rules';
import { voteOptionIds, type Decision } from '@domain/browser/decisions';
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
  readonly at?: number;
}

export interface AttentionRoleVacantItem {
  readonly role: 'curator';
  readonly mode?: 'auto' | 'manual';
  readonly pinnedMemberId?: string;
  readonly epoch: number;
  readonly sinceAt: number;
}

export const roleVacantMark = (
  role: string,
  epoch: number,
  mode: 'auto' | 'manual' = 'auto',
  pinnedMemberId = ''
): string => `role-vacant:${role}:${mode}:${pinnedMemberId}:${String(epoch)}`;

export interface AttentionState {
  readonly messages: readonly AttentionMessageItem[];
  readonly decisions: readonly Decision[];
  readonly tasks: readonly Task[];
  readonly roles?: readonly AttentionRoleVacantItem[];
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
  private readonly _persistedCuratorEpoch = signal<number>(this.readCuratorEpoch(this.roomId));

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
    const roles: AttentionRoleVacantItem[] = [];

    for (const item of items) {
      if (item.kind === 'message') {
        if (now - item.at <= MESSAGE_WINDOW_MS && !seen.has(messageMark(item.id))) {
          messages.push({
            id: item.id,
            memberId: item.memberId,
            how: item.how,
            at: item.at,
            ...(item.threadId ? { threadId: item.threadId } : {}),
          });
        }
      } else if (item.kind === 'decision') {
        const d = item.decision;
        // A room's creator has no stored role; a member without one is a person (protocol.ts, BrowserMember).
        const canAsk = viewer !== undefined && (viewer.role ?? 'human') === 'human';
        if (
          canAsk &&
          d.state === 'open' &&
          !d.votes.some(v => v.memberId === memberId && voteOptionIds(v).length > 0) &&
          stillAsks(d, now) &&
          !seen.has(decisionMark(d))
        ) {
          decisions.push(d);
        }
      } else if (item.kind === 'task') {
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
      } else {
        const effectiveEpoch = Math.max(item.epoch, this._persistedCuratorEpoch());
        const mark = roleVacantMark(item.role, effectiveEpoch, item.mode, item.pinnedMemberId ?? '');
        if (!seen.has(mark)) {
          roles.push({
            role: item.role,
            mode: item.mode,
            ...(item.pinnedMemberId ? { pinnedMemberId: item.pinnedMemberId } : {}),
            epoch: effectiveEpoch,
            sinceAt: item.sinceAt,
          });
        }
      }
    }

    decisions.sort((a, b) => (deadlineOf(a) ?? Infinity) - (deadlineOf(b) ?? Infinity) || a.createdAt - b.createdAt);
    tasks.sort((a, b) => Date.parse(handedInOf(a).at) - Date.parse(handedInOf(b).at));

    return { messages, decisions, tasks, roles };
  });

  readonly count = computed(() => {
    const a = this.attention();
    return a.messages.length + a.decisions.length + a.tasks.length + (a.roles?.length ?? 0);
  });

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => { this.applyEvents(events); },
      })
    );
    effect(() => {
      const leases = this.roomStore.roleLeases();
      const curator = leases.find(l => l.role === 'curator');
      if (curator) {
        this.recordCuratorEpoch(curator.epoch);
      }
    });
  }

  setRoomId(roomId: string): void {
    if (this.roomId === roomId) return;
    this.roomId = roomId;
    this._seen.set(this.prefs.loadAttentionSeen(roomId));
    this._persistedCuratorEpoch.set(this.readCuratorEpoch(roomId));
  }

  private readCuratorEpoch(roomId: string): number {
    if (!roomId) return 0;
    const stored = this.prefs.readLocalPref(`curator-epoch:${roomId}`);
    return typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
  }

  private recordCuratorEpoch(epoch: number): void {
    if (epoch > this._persistedCuratorEpoch()) {
      this._persistedCuratorEpoch.set(epoch);
      if (this.roomId) {
        this.prefs.writeLocalPref(`curator-epoch:${this.roomId}`, epoch);
      }
    }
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
    for (const item of items) {
      if (item.kind === 'role-vacant') {
        this.recordCuratorEpoch(item.epoch);
      }
    }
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
      ...(a.roles ?? []).map(r => roleVacantMark(r.role, r.epoch, r.mode, r.pinnedMemberId ?? '')),
    ]);
  }
}
