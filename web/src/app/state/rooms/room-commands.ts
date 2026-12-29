import { DOCUMENT } from '@angular/common';
import { Service, inject, signal } from '@angular/core';
import type { RecentRoom } from '@domain/browser/background';
import type { RoomSettings } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { AnswerOf, PayloadOf, RoomAction, ShareTicks } from '../../data-plane/protocol.model';
import { forgetCardRoom } from '../prefs/card-trust-forget';
import { RoomsStore } from './rooms-store';

@Service()
export class RoomCommands {
  private readonly plane = inject(DATA_PLANE);
  private readonly rooms = inject(RoomsStore);
  private readonly doc = inject(DOCUMENT);

  private readonly _busy = signal(false);
  private readonly _error = signal<unknown>(null);
  private readonly _notice = signal<string | null>(null);

  readonly busy = this._busy.asReadonly();
  readonly error = this._error.asReadonly();
  readonly notice = this._notice.asReadonly();

  clearFeedback(): void {
    this._error.set(null);
    this._notice.set(null);
  }

  clearNotice(): void {
    this._notice.set(null);
  }

  async run<A extends RoomAction>(
    roomId: string,
    action: A,
    payload: PayloadOf<A>
  ): Promise<AnswerOf<A>> {
    this._busy.set(true);
    this._error.set(null);
    try {
      return await this.plane.command(roomId, action, payload);
    } catch (error) {
      this._error.set(error);
      throw error;
    } finally {
      this._busy.set(false);
    }
  }

  createRoom(roomId: string, payload: { name: string; title: string; invite?: string }): Promise<Record<string, unknown>> {
    return this.run(roomId, 'create', payload);
  }

  requestJoin(roomId: string, payload: { name: string; kind: 'person' | 'companion'; publicKey?: string }): Promise<Record<string, unknown>> {
    return this.run(roomId, 'request', payload);
  }

  cancelJoin(roomId: string, requestId: string): Promise<Record<string, unknown>> {
    return this.run(roomId, 'cancel', { requestId });
  }

  /**
   * `expectKey`: the key the request was shown with; it stays on this device (source.ts), which vouches only for it. So
   * does `share`, what the host ticked to share with whom it admits.
   */
  decideJoin(roomId: string, requestId: string, admit: boolean, block?: boolean, expectKey?: string, share?: ShareTicks): Promise<Record<string, unknown>> {
    return this.run(roomId, 'decide', {
      requestId,
      admit,
      ...(block ? { block: true } : {}),
      ...(expectKey ? { expectKey } : {}),
      ...(share?.workspace && admit ? { shareWorkspace: true } : {}),
      ...(share?.history && admit ? { shareHistory: true } : {}),
    });
  }

  updateSettings(roomId: string, change: Partial<RoomSettings> & { readonly title?: string }): Promise<Record<string, unknown>> {
    return this.run(roomId, 'settings', change);
  }

  updateRepositories(roomId: string, change: { pin: string } | { unpin: string }): Promise<Record<string, unknown>> {
    return this.run(roomId, 'repositories', change);
  }

  renameMember(roomId: string, memberId: string, name: string): Promise<Record<string, unknown>> {
    return this.run(roomId, 'rename', { memberId, name });
  }

  renameAgent(roomId: string, memberId: string, name: string): Promise<Record<string, unknown>> {
    return this.renameMember(roomId, memberId, name);
  }

  removeMember(roomId: string, memberId: string): Promise<Record<string, unknown>> {
    return this.run(roomId, 'remove', { memberId });
  }

  /** The reader leaves the room: what this device kept for its cards goes with their place in it. */
  async leaveRoom(roomId: string, selfId: string): Promise<Record<string, unknown>> {
    const answer = await this.removeMember(roomId, selfId);
    forgetCardRoom(this.doc, roomId);
    return answer;
  }

  /** Shares the room's documents and canvas with a member, earlier ones included; it cannot be taken back. */
  shareWorkspace(roomId: string, memberId: string): Promise<Record<string, unknown>> {
    return this.run(roomId, 'share-workspace', { memberId });
  }

  transferHost(roomId: string, memberId: string): Promise<Record<string, unknown>> {
    return this.run(roomId, 'transfer-host', { memberId });
  }

  setAdmins(roomId: string, adminIds: readonly string[]): Promise<Record<string, unknown>> {
    return this.run(roomId, 'set-admins', { adminIds: [...adminIds] });
  }

  closeRoom(roomId: string): Promise<Record<string, unknown>> {
    return this.run(roomId, 'close', {});
  }

  async forgetRoom(roomId: string): Promise<readonly RecentRoom[]> {
    this._busy.set(true);
    this._error.set(null);
    try {
      const remaining = await this.plane.forget(roomId);
      // Whose cards to show without asking was a choice made in this room; it does not outlive the reader's place in it.
      forgetCardRoom(this.doc, roomId);
      this.rooms.applyRecent(remaining);
      return remaining;
    } catch (error) {
      this._error.set(error);
      throw error;
    } finally {
      this._busy.set(false);
    }
  }
}
