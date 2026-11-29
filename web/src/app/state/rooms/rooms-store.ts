import { DestroyRef, Service, computed, effect, inject, signal } from '@angular/core';
import type { RecentRoom } from '@domain/browser/background';
import type { UnreadCount } from '@domain/browser/unread';
import { ENTRY_CONTEXT } from '../../boot/entry-context';
import { TabTitle } from '../../boot/tab-title';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent, Health } from '../../data-plane/protocol.model';
import { Visibility } from '../../platform/visibility';

function sameCounts(
  a: Readonly<Record<string, UnreadCount>>,
  b: Readonly<Record<string, UnreadCount>>
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const va = a[k];
    const vb = b[k];
    if (va.unread !== vb.unread || va.mentions !== vb.mentions) return false;
    const wa = va.waiting ?? [];
    const wb = vb.waiting ?? [];
    if (wa.length !== wb.length) return false;
    for (let i = 0; i < wa.length; i++) {
      if (wa[i].id !== wb[i].id || wa[i].name !== wb[i].name || wa[i].kind !== wb[i].kind) {
        return false;
      }
    }
  }
  return true;
}

function sameRecent(a: readonly RecentRoom[], b: readonly RecentRoom[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].title !== b[i].title) return false;
  }
  return true;
}

@Service()
export class RoomsStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly visibility = inject(Visibility);
  private readonly tabTitle = inject(TabTitle);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  private readonly _deviceId = signal('');
  private readonly _name = signal('');
  private readonly _recent = signal<readonly RecentRoom[]>([], { equal: sameRecent });
  private readonly _counts = signal<Readonly<Record<string, UnreadCount>>>({}, { equal: sameCounts });
  private readonly _health = signal<Health | null>(null);
  private readonly _storageProblem = signal<string | undefined>(undefined);
  private readonly _started = signal(false);
  private readonly _startError = signal<unknown>(null);
  private readonly _openRoomId = signal<string | null>(null);
  private readonly _openRoomClosed = signal(false);

  readonly deviceId = this._deviceId.asReadonly();
  readonly name = this._name.asReadonly();
  readonly recent = this._recent.asReadonly();
  readonly counts = this._counts.asReadonly();
  readonly health = this._health.asReadonly();
  readonly storageProblem = this._storageProblem.asReadonly();
  readonly started = this._started.asReadonly();
  readonly startError = this._startError.asReadonly();
  readonly openRoomId = this._openRoomId.asReadonly();

  readonly totalUnread = computed(() => {
    const map = this._counts();
    let total = 0;
    for (const c of Object.values(map)) total += c.unread;
    return total;
  });

  readonly otherUnread = computed(() => {
    const map = this._counts();
    const openId = this._openRoomId();
    let total = 0;
    for (const [id, c] of Object.entries(map)) {
      if (id !== openId) total += c.unread;
    }
    return total;
  });

  readonly otherMentions = computed(() => {
    const map = this._counts();
    const openId = this._openRoomId();
    let total = 0;
    for (const [id, c] of Object.entries(map)) {
      if (id !== openId) total += c.mentions;
    }
    return total;
  });

  readonly totalWaiting = computed(() => {
    const map = this._counts();
    let total = 0;
    for (const c of Object.values(map)) total += c.waiting?.length ?? 0;
    return total;
  });

  private startPromise: Promise<void> | undefined;

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => { this.applyEvents(events); },
      })
    );

    effect(() => {
      const counts = this._counts();
      const openId = this._openRoomId();
      const closed = this._openRoomClosed();
      const visible = this.visibility.visible();
      const ownUnread =
        openId && !visible && !closed && Object.hasOwn(counts, openId) ? counts[openId].unread : 0;
      const unread = this.otherUnread() + ownUnread;
      const waiting = this.totalWaiting();
      this.tabTitle.setCounts(unread, waiting);
    });
  }

  ensureStarted(): Promise<void> {
    if (this._started()) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    const context = this.entry ?? {
      isLocal: this.plane.isLocal,
      accessTicket: null,
      pairLink: null,
      hostPins: {},
      createRoomHash: false,
      desktopAppHash: false,
      locale: 'en',
      formatLocale: 'en-US',
    };
    this.startPromise = this.plane
      .start(context)
      .then(result => {
        this._deviceId.set(result.deviceId);
        this._name.set(result.name);
        this._recent.set(result.recent);
        this._started.set(true);
        this._startError.set(null);
      })
      .catch((error: unknown) => {
        this._startError.set(error);
        this.startPromise = undefined;
        throw error;
      });
    return this.startPromise;
  }

  async refreshHealth(): Promise<Health> {
    const h = await this.plane.health();
    this._health.set(h);
    return h;
  }

  setOpenRoom(roomId: string | null, closed = false): void {
    this._openRoomId.set(roomId);
    this._openRoomClosed.set(closed);
  }

  setDisplayName(name: string): void {
    this._name.set(name);
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'counts') {
        this._counts.set(event.counts);
      } else if (event.t === 'recent') {
        this._recent.set(event.rooms);
      } else if (event.t === 'room.closed' && event.roomId === this._openRoomId()) {
        this._openRoomClosed.set(true);
      }
    }
  }

  applyRecent(rooms: readonly RecentRoom[]): void {
    this._recent.set(rooms);
  }

  applyCounts(counts: Readonly<Record<string, UnreadCount>>): void {
    this._counts.set(counts);
  }

  applyStorageProblem(problem: string | undefined): void {
    this._storageProblem.set(problem);
  }
}
