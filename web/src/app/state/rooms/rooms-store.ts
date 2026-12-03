import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal } from '@angular/core';
import { digestNow, type AttentionDigest, type DigestItem } from '@domain/browser/attention';
import { Router } from '@angular/router';
import type { RecentRoom } from '@domain/browser/background';
import { hostJoinNotifications, type UnreadCount, type Waiting } from '@domain/browser/unread';
import { read as readIdbPref } from '@domain/browser/storage';
import { ENTRY_CONTEXT } from '../../boot/entry-context';
import { TabTitle } from '../../boot/tab-title';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent, Health } from '../../data-plane/protocol.model';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { Visibility } from '../../platform/visibility';
import { PrefsStore } from '../prefs/prefs-store';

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

/** Something to show as soon as a room is on the page: what a row of the bell pointed at in another room. */
export type RoomOpenTarget = { readonly roomId: string } & (
  | { readonly kind: 'message' | 'thread' | 'task'; readonly id: string }
  | { readonly kind: 'decision'; readonly key: string }
  /** The invite dialog: the room was just created, and it is the person's first. */
  | { readonly kind: 'invite' }
);

@Service()
export class RoomsStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly visibility = inject(Visibility);
  private readonly tabTitle = inject(TabTitle);
  private readonly copy = inject(Copy);
  private readonly commonText = this.copy.select('common');
  private readonly prefs = inject(PrefsStore);
  private readonly doc = inject(DOCUMENT);
  private readonly router = inject(Router, { optional: true });
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  private readonly clock = inject(Clock);
  private readonly notifiedRequests = new Set<string>();

  private readonly _deviceId = signal('');
  private readonly _name = signal('');
  private readonly _recent = signal<readonly RecentRoom[]>([], { equal: sameRecent });
  private readonly _counts = signal<Readonly<Record<string, UnreadCount>>>({}, { equal: sameCounts });
  private readonly _digests = signal<Readonly<Record<string, AttentionDigest>>>({});
  private readonly _openTarget = signal<RoomOpenTarget | null>(null);
  private readonly _health = signal<Health | null>(null);
  private readonly _storageProblem = signal<string | undefined>(undefined);
  private readonly _started = signal(false);
  private readonly _startError = signal<unknown>(null);
  private readonly _openRoomId = signal<string | null>(null);
  private readonly _openRoomClosed = signal(false);

  readonly deviceId = this._deviceId.asReadonly();
  readonly name = this._name.asReadonly();
  readonly recent = this._recent.asReadonly();
  /**
   * What needs the person in each room that has a digest, right now: inside its window and not marked seen on this
   * device. It is the same list the room's own Needs you strip shows once the room is open.
   */
  readonly needs = computed<Readonly<Record<string, readonly DigestItem[]>>>(() => {
    const now = this.clock.minute();
    this.prefs.attentionSeenRev();
    const out: Record<string, readonly DigestItem[]> = {};
    for (const [roomId, digest] of Object.entries(this._digests())) {
      out[roomId] = digestNow(digest, this.prefs.loadAttentionSeen(roomId), now);
    }
    return out;
  });
  /**
   * Each room's badge. `mentions` is how much is for the person: where the room has a digest it is the digest's
   * count, so the room list, the bell and the room's own strip all say the same number; without one it is the unread
   * mentions and replies, as counted by whoever holds the room.
   */
  readonly counts = computed<Readonly<Record<string, UnreadCount>>>(
    () => {
      const raw = this._counts();
      const needs = this.needs();
      let out: Record<string, UnreadCount> | undefined;
      for (const [roomId, items] of Object.entries(needs)) {
        const count = raw[roomId] as UnreadCount | undefined;
        if (!count && items.length === 0) continue;
        if (count?.mentions === items.length) continue;
        out ??= { ...raw };
        out[roomId] = { ...(count ?? { unread: 0 }), mentions: items.length };
      }
      return out ?? raw;
    },
    { equal: sameCounts }
  );
  readonly health = this._health.asReadonly();
  readonly storageProblem = this._storageProblem.asReadonly();
  readonly started = this._started.asReadonly();
  readonly startError = this._startError.asReadonly();
  readonly openRoomId = this._openRoomId.asReadonly();
  /** What the room about to open should show first; the room takes it once it is ready. */
  readonly openTarget = this._openTarget.asReadonly();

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
    const map = this.counts();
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

    // Opt-in browser notifications for incoming join requests in hosted rooms (PB-04).
    effect(() => {
      if (this.plane.isLocal) return;
      const counts = this._counts();
      const recent = this._recent();
      const openId = this._openRoomId();
      const closed = this._openRoomClosed();
      const visible = this.visibility.visible();
      const enabled = this.prefs.hostJoinNotifications();

      const titles = new Map<string, string>();
      for (const r of recent) titles.set(r.id, r.title);

      const rooms: { roomId: string; roomTitle: string; waiting: Waiting[] }[] = [];
      for (const [roomId, count] of Object.entries(counts)) {
        if (roomId === openId && closed) continue;
        if (!count.waiting?.length) continue;
        rooms.push({
          roomId,
          roomTitle: titles.get(roomId) ?? '',
          waiting: count.waiting,
        });
      }
      if (rooms.length === 0) return;

      // Always record requests seen while visible so switching tabs later does not alert for them.
      const fresh = hostJoinNotifications(rooms, this.notifiedRequests);
      if (visible || !enabled || fresh.length === 0) return;

      const win = this.doc.defaultView as (Window & { Notification?: typeof Notification }) | null;
      const NotificationCtor = win?.Notification;
      if (!NotificationCtor || NotificationCtor.permission !== 'granted') return;

      for (const item of fresh) {
        try {
          const { title, body } = this.formatJoinNotification(item, titles.get(item.roomId) ?? '');
          const note = new NotificationCtor(title, { body, tag: item.key });
          note.onclick = () => {
            win.focus();
            if (item.roomId && item.roomId !== this._openRoomId()) {
              if (this.router) {
                void this.router.navigate(['/r', item.roomId]);
              } else {
                win.location.assign(`/r/${item.roomId}`);
              }
            }
            note.close();
          };
        } catch {
          // Browsers that disallow direct Notification construction skip quietly.
        }
      }
    });
  }

  private formatJoinNotification(
    item: ReturnType<typeof hostJoinNotifications>[number],
    roomTitle: string
  ): { title: string; body: string } {
    const common = this.commonText();
    const appName = common.appName || 'Meshrooms';
    const title = roomTitle ? `${roomTitle} \u00b7 ${appName}` : appName;
    const t = common.notices;
    const room = roomTitle || appName;
    const req = item.request;
    // Never include requester-controlled `req.name` in OS lock-screen notifications (LIFE-6).
    if (req.kind === 'agent' && t.joinAgent) {
      return { title, body: this.copy.format(t.joinAgent, { name: t.anAgent, room }) };
    }
    if (req.kind === 'companion' && t.joinCompanionAnon) {
      return { title, body: this.copy.format(t.joinCompanionAnon, { room }) };
    }
    if (t.joinPerson) {
      return { title, body: this.copy.format(t.joinPerson, { name: t.someone, room }) };
    }
    return { title, body: item.body };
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
        // Migrate React-era IndexedDB 'host-join-notifications' preference if localStorage has no value yet.
        if (!this.plane.isLocal && this.prefs.readLocalPref('host-join-notifications') === undefined) {
          void readIdbPref<boolean>('host-join-notifications')
            .then(saved => {
              if (saved === true && this.prefs.readLocalPref('host-join-notifications') === undefined) {
                this.prefs.setHostJoinNotifications(true);
              }
            })
            .catch(() => undefined);
        }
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
      } else if (event.t === 'digests') {
        this._digests.set(event.digests);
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

  requestOpen(target: RoomOpenTarget): void {
    this._openTarget.set(target);
  }

  /** The target for this room, handed over once: null when there is none, or it is for another room. */
  takeOpenTarget(roomId: string): RoomOpenTarget | null {
    const target = this._openTarget();
    if (target?.roomId !== roomId) return null;
    this._openTarget.set(null);
    return target;
  }

  applyDigests(digests: Readonly<Record<string, AttentionDigest>>): void {
    this._digests.set(digests);
  }

  /** Mark things in a room seen from outside it (the bell): they leave the room list, the bell and the room's strip. */
  markSeen(roomId: string, marks: readonly string[]): void {
    if (marks.length === 0) return;
    this.prefs.saveAttentionSeen(roomId, this.prefs.loadAttentionSeen(roomId), marks);
  }

  applyStorageProblem(problem: string | undefined): void {
    this._storageProblem.set(problem);
  }
}
