import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { Decision, DecisionDraft } from '@domain/browser/decisions';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent, DecisionView } from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

@Injectable()
export class DecisionsStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _decisions = signal<readonly DecisionView[]>([]);

  readonly decisions = this._decisions.asReadonly();
  readonly openCount = computed(() => this._decisions().filter(d => d.state === 'open').length);

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => { this.applyEvents(events); },
      })
    );
  }

  setRoomId(roomId: string): void {
    this.roomId = roomId;
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'decisions' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.value);
      }
    }
  }

  apply(rev: number, value: readonly DecisionView[]): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._decisions.set(value);
  }

  openDecision(draft: DecisionDraft): Promise<unknown> {
    return this.plane.session(this.roomId, { kind: 'openDecision', draft });
  }

  reviseDecision(
    decision: Decision,
    change: { readonly addOption?: string; readonly close?: boolean; readonly withdraw?: boolean }
  ): Promise<void> {
    return this.plane.session(this.roomId, { kind: 'reviseDecision', decision, change });
  }

  vote(decision: Decision, optionId: string | readonly string[] | null, comment?: string): Promise<void> {
    return this.plane.session(this.roomId, { kind: 'vote', decision, optionId, comment });
  }
}
