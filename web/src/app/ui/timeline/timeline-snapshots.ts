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

  /**
   * The row's height measured at this width, or else at the nearest width it was measured at. A row rewraps only a
   * little from one width to the next, so that is far closer than a fresh estimate: a view moving to a width it has
   * never been at (a side panel sliding open beside it) keeps its rows where they were.
   */
  sizeNear(roomKey: string, widthBucket: number, itemKey: string): number | undefined {
    const entry = this.rooms.get(roomKey);
    if (!entry) return undefined;
    const exact = entry.buckets.get(widthBucket)?.get(itemKey);
    if (exact !== undefined) return exact;
    let nearest: number | undefined;
    let distance = Infinity;
    for (const [bucket, sizes] of entry.buckets) {
      const px = sizes.get(itemKey);
      const d = Math.abs(bucket - widthBucket);
      if (px !== undefined && d < distance) {
        nearest = px;
        distance = d;
      }
    }
    return nearest;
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
