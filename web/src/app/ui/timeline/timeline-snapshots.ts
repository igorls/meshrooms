import { Service } from '@angular/core';
import type { VirtualItem } from '@tanstack/angular-virtual';

export const TIMELINE_WIDTH_BUCKET_PX = 40;
export const TIMELINE_SNAPSHOT_LRU_CAP = 8;

export interface TimelineRoomSnapshot {
  readonly items: VirtualItem[];
  readonly offset: number | null;
  readonly atEnd: boolean;
  readonly anchorKey: string | null;
}

interface RoomSnapshotEntry {
  snapshot: TimelineRoomSnapshot | null;
  buckets: Map<number, Map<string, number>>;
}

export function widthBucketOf(widthPx: number): number {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return TIMELINE_WIDTH_BUCKET_PX;
  return Math.max(
    TIMELINE_WIDTH_BUCKET_PX,
    Math.round(widthPx / TIMELINE_WIDTH_BUCKET_PX) * TIMELINE_WIDTH_BUCKET_PX
  );
}

@Service()
export class TimelineSnapshots {
  private readonly rooms = new Map<string, RoomSnapshotEntry>();

  get(roomKey: string): TimelineRoomSnapshot | undefined {
    const entry = this.touch(roomKey);
    return entry?.snapshot ?? undefined;
  }

  save(roomKey: string, snapshot: TimelineRoomSnapshot): void {
    const entry = this.ensureRoom(roomKey);
    entry.snapshot = snapshot;
  }

  size(roomKey: string, widthBucket: number, itemKey: string): number | undefined {
    const entry = this.rooms.get(roomKey);
    return entry?.buckets.get(widthBucket)?.get(itemKey);
  }

  recordSize(roomKey: string, widthBucket: number, itemKey: string, px: number): void {
    if (!Number.isFinite(px) || px <= 0) return;
    const entry = this.ensureRoom(roomKey);
    let bucketMap = entry.buckets.get(widthBucket);
    if (!bucketMap) {
      bucketMap = new Map();
      entry.buckets.set(widthBucket, bucketMap);
    }
    bucketMap.set(itemKey, px);
  }

  roomKeys(): readonly string[] {
    return [...this.rooms.keys()];
  }

  clear(roomKey?: string): void {
    if (roomKey === undefined) {
      this.rooms.clear();
    } else {
      this.rooms.delete(roomKey);
    }
  }

  private touch(roomKey: string): RoomSnapshotEntry | undefined {
    const entry = this.rooms.get(roomKey);
    if (!entry) return undefined;
    this.rooms.delete(roomKey);
    this.rooms.set(roomKey, entry);
    return entry;
  }

  private ensureRoom(roomKey: string): RoomSnapshotEntry {
    const existing = this.touch(roomKey);
    if (existing) return existing;
    while (this.rooms.size >= TIMELINE_SNAPSHOT_LRU_CAP) {
      const oldest = this.rooms.keys().next().value;
      if (oldest === undefined) break;
      this.rooms.delete(oldest);
    }
    const created: RoomSnapshotEntry = { snapshot: null, buckets: new Map() };
    this.rooms.set(roomKey, created);
    return created;
  }
}
