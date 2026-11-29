import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { AttachmentRef } from '@domain/browser/files';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type {
  DataEvent,
  MessageRowView,
  ThreadSummaryView,
  ThreadSurface,
  ThreadsSnapshot,
} from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

const EMPTY_MESSAGES: readonly MessageRowView[] = [];
const EMPTY_THREADS: Readonly<Record<string, readonly MessageRowView[]>> = {};
const EMPTY_SUMMARIES: Readonly<Record<string, ThreadSummaryView>> = {};

export interface ThreadSendOptions {
  readonly replyTo?: string;
  readonly files?: readonly { readonly ref: AttachmentRef; readonly bytes: Uint8Array }[];
}

@Injectable()
export class ThreadStore {
  private readonly bridge = inject(DataBridge);
  private readonly dataPlane = inject(DATA_PLANE);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _threads = signal<Readonly<Record<string, readonly MessageRowView[]>>>(EMPTY_THREADS);
  private readonly _summaries = signal<Readonly<Record<string, ThreadSummaryView>>>(EMPTY_SUMMARIES);
  private readonly _sending = signal(false);
  private readonly _error = signal<unknown>(null);

  readonly threads = this._threads.asReadonly();
  readonly summaries = this._summaries.asReadonly();
  readonly sending = this._sending.asReadonly();
  readonly error = this._error.asReadonly();

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => {
          this.applyEvents(events);
        },
      })
    );
  }

  setRoomId(roomId: string): void {
    if (this.roomId === roomId) return;
    this.roomId = roomId;
    this.rev = 0;
    this._threads.set(EMPTY_THREADS);
    this._summaries.set(EMPTY_SUMMARIES);
    this._error.set(null);
  }

  messagesFor(threadId: string): readonly MessageRowView[] {
    return this._threads()[threadId] ?? EMPTY_MESSAGES;
  }

  summaryFor(threadId: string): ThreadSummaryView | undefined {
    return this._summaries()[threadId];
  }

  clearError(): void {
    this._error.set(null);
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'threads.snapshot' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.value);
      }
    }
  }

  apply(rev: number, value: ThreadsSnapshot): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._threads.set(value.threads);
    this._summaries.set(value.summaries);
  }

  async sendToThread(
    threadId: string,
    text: string,
    surface?: ThreadSurface,
    opts?: ThreadSendOptions
  ): Promise<void> {
    if (!this.roomId) {
      throw new Error('Room is not open');
    }
    this._sending.set(true);
    this._error.set(null);
    try {
      await this.dataPlane.session(this.roomId, {
        kind: 'send',
        text,
        threadId,
        ...(surface && surface !== 'thread' ? { surface } : {}),
        ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
        ...(opts?.files?.length ? { files: opts.files } : {}),
      });
    } catch (err) {
      this._error.set(err);
      throw err;
    } finally {
      this._sending.set(false);
    }
  }
}
