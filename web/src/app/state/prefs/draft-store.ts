import { Service, signal } from '@angular/core';
import { RoomDrafts, type RoomDraft } from '@domain/browser/drafts';

@Service()
export class DraftStore {
  private readonly drafts = new RoomDrafts(() => sessionStorage);
  private readonly _revision = signal(0);
  private readonly _saveFailed = signal(false);

  readonly revision = this._revision.asReadonly();
  readonly saveFailed = this._saveFailed.asReadonly();

  read(deviceId: string, roomId: string): RoomDraft {
    return this.drafts.read(deviceId, roomId);
  }

  has(deviceId: string, roomId: string): boolean {
    this._revision();
    return this.drafts.has(deviceId, roomId);
  }

  /** Synchronous write to sessionStorage so in-app navigation cannot race ahead of saving. */
  save(deviceId: string, roomId: string, draft: RoomDraft): boolean {
    const ok = this.drafts.save(deviceId, roomId, draft);
    this._saveFailed.set(!ok);
    this._revision.update(n => n + 1);
    return ok;
  }

  clear(deviceId: string, roomId: string): boolean {
    return this.save(deviceId, roomId, { text: '' });
  }
}
