import { TestBed } from '@angular/core/testing';
import {
  TIMELINE_SNAPSHOT_LRU_CAP,
  TIMELINE_WIDTH_BUCKET_PX,
  TimelineSnapshots,
  widthBucketOf,
} from './timeline-snapshots';

describe('TimelineSnapshots', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({});
  });

  it('rounds container widths into 40px buckets', () => {
    expect(TIMELINE_WIDTH_BUCKET_PX).toBe(40);
    expect(widthBucketOf(0)).toBe(40);
    expect(widthBucketOf(379)).toBe(360);
    expect(widthBucketOf(380)).toBe(400);
    expect(widthBucketOf(720)).toBe(720);
  });

  it('stores per-width-bucket measured heights independently', () => {
    const snapshots = TestBed.inject(TimelineSnapshots);
    snapshots.recordSize('room-1', 400, 'msg-1', 92);
    snapshots.recordSize('room-1', 800, 'msg-1', 54);

    expect(snapshots.size('room-1', 400, 'msg-1')).toBe(92);
    expect(snapshots.size('room-1', 800, 'msg-1')).toBe(54);
    expect(snapshots.size('room-1', 600, 'msg-1')).toBeUndefined();
  });

  it('evicts least-recently-used rooms past the 8-room cap', () => {
    const snapshots = TestBed.inject(TimelineSnapshots);
    for (let i = 1; i <= TIMELINE_SNAPSHOT_LRU_CAP; i++) {
      snapshots.save(`room-${String(i)}`, {
        items: [],
        offset: i * 100,
        atEnd: false,
        anchorKey: `k-${String(i)}`,
      });
    }
    expect(snapshots.roomKeys().length).toBe(8);

    // Touch room-1 so room-2 becomes oldest
    expect(snapshots.get('room-1')?.offset).toBe(100);

    snapshots.save('room-9', {
      items: [],
      offset: 900,
      atEnd: true,
      anchorKey: null,
    });

    expect(snapshots.roomKeys().length).toBe(8);
    expect(snapshots.get('room-1')?.offset).toBe(100);
    expect(snapshots.get('room-2')).toBeUndefined();
    expect(snapshots.get('room-9')?.atEnd).toBe(true);
  });
});
