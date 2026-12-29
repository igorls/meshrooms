import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { FileView } from '@domain/browser/peers';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent, FilesDelta, ImageMessageView, SharedFileEntryView } from '../../data-plane/protocol.model';
import { ROOM_ID } from './room-context';

@Injectable()
export class FilesStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private rev = 0;

  private readonly _files = signal<Readonly<Record<string, FileView>>>({});
  private readonly _evicted = signal<ReadonlySet<string>>(new Set());
  private readonly _sharedFiles = signal<readonly SharedFileEntryView[]>([]);
  private readonly _imageMessages = signal<readonly ImageMessageView[]>([]);

  readonly files = this._files.asReadonly();
  readonly evicted = this._evicted.asReadonly();
  /**
   * Every attachment of the messages this device holds for the room, newest first, once each: retracted messages left
   * out, and only messages this member may see (a device is never sent the others).
   */
  readonly sharedFiles = this._sharedFiles.asReadonly();
  /** The messages with images this device holds for the room, oldest first, each with all of its images. */
  readonly imageMessages = this._imageMessages.asReadonly();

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
      if (event.t === 'files' && (!this.roomId || event.roomId === this.roomId)) {
        this.apply(event.rev, event.value);
      }
    }
  }

  apply(rev: number, value: FilesDelta): void {
    if (rev <= this.rev) return;
    this.rev = rev;
    this._files.set(value.files);
    this._evicted.set(new Set(value.evicted));
    if (value.sharedFiles) this._sharedFiles.set(value.sharedFiles);
    if (value.imageMessages) this._imageMessages.set(value.imageMessages);
  }

  requestFile(sha: string): Promise<void> {
    return this.plane.session(this.roomId, { kind: 'requestFile', sha });
  }

  isEvicted(sha: string): boolean {
    return this._evicted().has(sha);
  }
}
