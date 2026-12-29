import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { TranslationService, type TranslationNamespaces } from '@angular-translation-service/core';
import { digestMark, type DigestItem } from '@domain/browser/attention';
import { NOTIFY_CATALOG, notifyLine, type NotifyKind } from '@domain/browser/notify-catalog';
import type { UnreadCount, Waiting } from '@domain/browser/unread';
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent } from '../../data-plane/protocol.model';
import { Copy } from '../../platform/i18n/copy';
import { Notifier, type NoteLink } from '../../platform/notifier';
import { PwaService } from '../../platform/pwa.service';
import { scheduleInterval } from '../../platform/timers';
import { Visibility } from '../../platform/visibility';
import { PrefsStore } from '../prefs/prefs-store';
import { OperatorRequestsStore, type OperatorRequestView } from '../rooms/operator-requests-store';
import { RoomsStore, type RoomOpenTarget } from '../rooms/rooms-store';
import { NotifySettingsStore } from './notify-settings-store';

type NoteCopy = TranslationNamespaces['notify']['note'];

/** The person put the "turn on notifications" prompt away, in this browser. */
const PROMPT_DISMISSED_KEY = 'notify-prompt-dismissed';
/** While a room is in front on the local page, the page tells the app so this often (the app forgets after 35 s). */
const VIEWING_EVERY_MS = 20_000;
const ROOM_PATH = /^\/r\/[a-f0-9-]{36}$/;
const ROOM_ID = /^[a-f0-9-]{36}$/;

/** An agent of the person's that would not answer, as the open room's reach notice works it out. */
export interface UnreachableAgent {
  readonly name: string;
}

/**
 * Decides what this browser tells the person outside the page, from what the stores already hold: each room's digest
 * and count, who waits at a door, the agents' private requests. The rules are the desktop app's (server/notifications.ts):
 *
 * - nothing while the person is looking (the tab visible and its window focused): the bell and the room list say it;
 * - nothing about a room the person's desktop app is online in: the app tells them, once;
 * - what stood when a room was first seen is the baseline, never news;
 * - one notification per room and kind of thing (a tag), replaced as more arrives and taken down once it is settled;
 * - the person's settings decide the rest (state/notify/notify-settings-store.ts).
 *
 * On the page the desktop app serves it posts nothing, since the app does: there it only tells the app which room is
 * in front, so the app stays quiet about that one.
 */
@Service()
export class NotifyWatch {
  private readonly plane = inject(DATA_PLANE);
  private readonly rooms = inject(RoomsStore);
  private readonly requests = inject(OperatorRequestsStore);
  private readonly settings = inject(NotifySettingsStore);
  private readonly notifier = inject(Notifier);
  private readonly pwa = inject(PwaService);
  private readonly visibility = inject(Visibility);
  private readonly copy = inject(Copy);
  private readonly i18n = inject(TranslationService);
  private readonly bridge = inject(DataBridge);
  private readonly prefs = inject(PrefsStore);
  private readonly doc = inject(DOCUMENT);
  private readonly router = inject(Router, { optional: true });
  private readonly destroyRef = inject(DestroyRef);

  private readonly common = this.copy.select('common');
  private readonly text = this.copy.select('notify');

  private readonly focused = signal(this.doc.hasFocus());
  /** The person is looking at Meshrooms: the tab is visible and its window has the focus. */
  readonly attended = computed(() => this.visibility.visible() && this.focused());

  private readonly missed = signal(false);
  private readonly promptDismissed = signal(this.prefs.readLocalPref(PROMPT_DISMISSED_KEY) === true);
  /**
   * Something for the person arrived unseen and could not be told, because the browser was never asked: the moment
   * to offer notifications, once, where the person can say yes with a press.
   */
  readonly promptDue = computed(
    () =>
      !this.plane.isLocal &&
      this.missed() &&
      !this.promptDismissed() &&
      this.notifier.permission() === 'default' &&
      this.settings.settings().enabled
  );

  /** Each room's digest as last seen, by seen mark; a room not in it yet gives its baseline. */
  private readonly seenNeeds = new Map<string, Set<string>>();
  private readonly seenUnread = new Map<string, number>();
  private readonly seenJoins = new Map<string, Set<string>>();
  /** How much each room's notification stands for, until it is taken down. */
  private readonly toldRooms = new Map<string, number>();
  private readonly seenAsks = new Set<string>();
  /** Tags with a notification out. */
  private readonly live = new Set<string>();
  /** Rooms this browser asked to join and still waits for. */
  private readonly asked = new Set<string>();
  private readonly titles = new Map<string, string>();

  constructor() {
    const win = this.doc.defaultView;
    if (win) {
      const onFocus = () => {
        this.focused.set(true);
      };
      const onBlur = () => {
        this.focused.set(false);
      };
      win.addEventListener('focus', onFocus);
      win.addEventListener('blur', onBlur);
      this.destroyRef.onDestroy(() => {
        win.removeEventListener('focus', onFocus);
        win.removeEventListener('blur', onBlur);
      });
    }

    if (this.plane.isLocal) {
      this.tellAppWhatIsInFront();
      return;
    }

    this.notifier.onOpen(link => {
      this.open(link);
    });
    // As they arrive, not when the tab is next looked at: a hidden tab is when this matters.
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: () => undefined,
        peek: events => {
          this.roomEvents(events);
        },
      })
    );

    effect(() => {
      const needs = this.rooms.needs();
      const counts = this.rooms.counts();
      const attended = this.attended();
      const openId = this.rooms.openRoomId();
      for (const room of this.rooms.recent()) this.titles.set(room.id, room.title);
      untracked(() => {
        this.roomsChanged(needs, counts, attended, openId);
      });
    });

    effect(() => {
      const pending = this.requests.pending();
      const attended = this.attended();
      untracked(() => {
        this.asksChanged(pending, attended);
      });
    });

    // The installed app's badge: everything that waits on the person (their agents' requests, what the rooms' bells
    // count, who is at a door), unless they turned the count off.
    this.requests.takeBadge();
    effect(() => {
      const total = this.requests.pendingCount() + this.rooms.needsYou();
      this.pwa.setAppBadge(this.settings.settings().badge ? total : 0);
    });

    // While the person can be told, the rooms held in the background stay connected however long the tabs are hidden.
    effect(() => {
      this.plane.keepBackground?.(this.settings.settings().enabled && this.notifier.permission() === 'granted');
    });
  }

  /** Asks the browser for permission, from the prompt's or the settings page's button. */
  async turnOn(): Promise<void> {
    await this.notifier.request();
    this.missed.set(false);
  }

  dismissPrompt(): void {
    this.promptDismissed.set(true);
    this.prefs.writeLocalPref(PROMPT_DISMISSED_KEY, true);
  }

  /** One notification as the person would get it, from Settings: through the app on its page, from this browser otherwise. */
  async test(): Promise<boolean> {
    if (this.plane.isLocal) {
      const api = this.plane.roomNotifications;
      if (!api?.test) return false;
      await api.test();
      return true;
    }
    await this.i18n.ensureNamespaces(['notify']);
    const t = this.text().note;
    return this.notifier.post({
      tag: 'test',
      title: t.testTitle,
      body: t.testBody,
      silent: this.settings.silent('for-you'),
      sticky: false,
      path: '/rooms',
    });
  }

  /**
   * The open room's agents that would not answer, as its reach notice shows them: told while the person is not
   * looking, and taken down once every one of them is back.
   */
  reach(roomId: string, agents: readonly UnreachableAgent[]): void {
    const tag = `reach:${roomId}`;
    if (agents.length === 0) {
      this.withdraw(tag);
      return;
    }
    if (this.plane.isLocal || this.live.has(tag) || this.attended() || this.appTells(roomId)) return;
    void this.post('agent-unreachable', tag, roomId, t =>
      agents.length > 1
        ? this.copy.plural(t.reachSeveral, agents.length)
        : this.copy.format(t.reach, { agent: notifyLine(agents[0].name, 40) || t.anAgent })
    );
  }

  private appTells(roomId: string): boolean {
    const counts = this.rooms.counts();
    return Object.hasOwn(counts, roomId) && counts[roomId].app === true;
  }

  private roomsChanged(
    needs: Readonly<Record<string, readonly DigestItem[]>>,
    counts: Readonly<Record<string, UnreadCount>>,
    attended: boolean,
    openId: string | null
  ): void {
    for (const roomId of new Set([...Object.keys(needs), ...Object.keys(counts)])) {
      const count = Object.hasOwn(counts, roomId) ? counts[roomId] : undefined;
      const items = Object.hasOwn(needs, roomId) ? needs[roomId] : [];
      this.joinsChanged(roomId, count, attended);

      const before = this.seenNeeds.get(roomId);
      const unreadBefore = this.seenUnread.get(roomId);
      const unread = count?.unread ?? 0;
      this.seenNeeds.set(roomId, new Set(items.map(digestMark)));
      this.seenUnread.set(roomId, unread);
      const tag = `room:${roomId}`;
      // Read, or in front: whatever was told about this room is settled.
      if ((attended && openId === roomId) || (items.length === 0 && unread === 0)) {
        this.toldRooms.delete(roomId);
        this.withdraw(tag);
        continue;
      }
      if (before === undefined || attended || count?.app) continue;
      const level = this.settings.levelOf(roomId);
      const fresh = items.filter(item => {
        if (before.has(digestMark(item))) return false;
        // From before the person joined, handed to them later: listed in the room's bell, and no news.
        if (item.earlier) return false;
        const kind = kindOf(item);
        if ((kind === 'mention' || kind === 'reply') && level === 'off') return false;
        return this.settings.allows(kind);
      });
      if (fresh.length > 0) {
        const total = (this.toldRooms.get(roomId) ?? 0) + fresh.length;
        this.toldRooms.set(roomId, total);
        const last = fresh[fresh.length - 1];
        void this.post(kindOf(last), tag, roomId, t => (total > 1 ? this.copy.plural(t.several, total, { room: this.roomName(roomId, t) }) : this.itemText(t, last)), targetOf(roomId, last));
      } else if (level === 'all' && unreadBefore !== undefined && unread > unreadBefore && this.settings.allows('message')) {
        void this.post('message', tag, roomId, t => this.copy.plural(t.messages, unread, { room: this.roomName(roomId, t) }));
      }
    }
  }

  /** Who waits at a room's door: each request once, by what kind of thing it is, never by the name it gave itself. */
  private joinsChanged(roomId: string, count: UnreadCount | undefined, attended: boolean): void {
    const waiting: readonly Waiting[] = count?.waiting ?? [];
    const before = this.seenJoins.get(roomId);
    this.seenJoins.set(roomId, new Set(waiting.map(w => w.id)));
    const tag = `join:${roomId}`;
    if (waiting.length === 0) {
      this.withdraw(tag);
      return;
    }
    const fresh = waiting.filter(w => !before?.has(w.id));
    // A room first seen with someone already at its door is no baseline to skip: requests expire in ten minutes.
    if (fresh.length === 0 || attended || count?.app || !this.settings.allows('join-request')) return;
    const first = fresh[0];
    void this.post('join-request', tag, roomId, t =>
      this.copy.format(first.kind === 'agent' ? t.joinAgent : first.kind === 'companion' ? t.joinDevice : t.joinPerson, { room: this.roomName(roomId, t) })
    );
  }

  /** The agents' private requests: each once while it waits; a room's notification comes down when none waits there. */
  private asksChanged(pending: readonly OperatorRequestView[], attended: boolean): void {
    const waitingRooms = new Set(pending.map(p => p.roomId));
    for (const tag of [...this.live]) if (tag.startsWith('ask:') && !waitingRooms.has(tag.slice(4))) this.withdraw(tag);
    const fresh = pending.filter(p => !this.seenAsks.has(p.requestId));
    for (const p of pending) this.seenAsks.add(p.requestId);
    if (fresh.length === 0 || attended || !this.settings.allows('agent-request')) return;
    for (const roomId of new Set(fresh.map(p => p.roomId))) {
      if (this.appTells(roomId)) continue;
      const here = pending.filter(p => p.roomId === roomId), top = fresh.find(p => p.roomId === roomId);
      if (!top) continue;
      const previews = this.settings.settings().previews;
      void this.post('agent-request', `ask:${roomId}`, roomId, t => {
        if (here.length > 1) return this.copy.plural(t.asks, here.length);
        const agent = notifyLine(top.agentName, 40) || t.anAgent;
        if (!previews) return this.copy.format(t.askQuiet, { agent });
        return this.copy.format(top.risk === 'high' ? t.askHigh : t.ask, { agent, title: notifyLine(top.title) });
      }, undefined, top.roomTitle);
    }
  }

  /** The person's own way into a room, and a room closing, from the events of the rooms this tab holds. */
  private roomEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'room.status') {
        const parts = event.parts;
        if (typeof parts.title === 'string' && parts.title) this.titles.set(event.roomId, parts.title);
        if (parts.request?.state === 'pending') this.asked.add(event.roomId);
        if (parts.memberId && this.asked.delete(event.roomId) && !this.attended() && this.settings.allows('admitted'))
          void this.post('admitted', `admitted:${event.roomId}`, event.roomId, t => t.admitted);
      } else if (event.t === 'room.closed') {
        this.asked.delete(event.roomId);
        if (!this.attended() && !this.appTells(event.roomId) && this.settings.allows('room-closed'))
          void this.post('room-closed', `closed:${event.roomId}`, event.roomId, t => t.roomClosed);
      }
    }
  }

  private itemText(t: NoteCopy, item: DigestItem): string {
    const previews = this.settings.settings().previews;
    if (item.kind === 'decision') {
      const question = previews ? notifyLine(item.question) : '';
      return question ? this.copy.format(t.decision, { question }) : t.decisionQuiet;
    }
    const name = notifyLine(item.name, 40) || t.someone;
    if (item.kind === 'task') {
      const title = previews ? notifyLine(item.title) : '';
      return title ? this.copy.format(t.task, { name, title }) : this.copy.format(t.taskQuiet, { name });
    }
    const text = previews ? notifyLine(item.excerpt) : '';
    if (item.how === 'needs-human') return text ? this.copy.format(t.needsPerson, { name, text }) : this.copy.format(t.needsPersonQuiet, { name });
    if (item.how === 'reply') return text ? this.copy.format(t.reply, { name, text }) : this.copy.format(t.replyQuiet, { name });
    return text ? this.copy.format(t.mention, { name, text }) : this.copy.format(t.mentionQuiet, { name });
  }

  private roomName(roomId: string, t: NoteCopy): string {
    return notifyLine(this.titles.get(roomId), 40) || t.aRoom;
  }

  /**
   * Posts one notification, unless the browser was never asked: then it only notes that something was missed, so the
   * page can offer notifications where a press can grant them.
   */
  private async post(kind: NotifyKind, tag: string, roomId: string, body: (t: NoteCopy) => string, target?: RoomOpenTarget, roomTitle?: string): Promise<void> {
    const permission = this.notifier.permission();
    if (permission !== 'granted' && permission !== 'default') return;
    try {
      await this.i18n.ensureNamespaces(['notify']);
    } catch {
      return;
    }
    if (permission === 'default') {
      // The prompt's words are loaded now, so it can be shown.
      this.missed.set(true);
      return;
    }
    const t = this.text().note, app = this.common().appName || 'Meshrooms';
    const room = notifyLine(roomTitle ?? this.titles.get(roomId), 40);
    const tier = NOTIFY_CATALOG[kind].tier;
    this.live.add(tag);
    const shown = await this.notifier.post({
      tag,
      title: room ? `${room} · ${app}` : app,
      body: body(t),
      silent: this.settings.silent(tier),
      sticky: tier === 'urgent',
      path: `/r/${roomId}`,
      ...(target ? { target } : {}),
    });
    if (!shown) this.live.delete(tag);
  }

  private withdraw(tag: string): void {
    if (this.live.delete(tag)) void this.notifier.withdraw(tag);
  }

  /** A notification was clicked: go to its room and show what it was about. Only this app's own room routes are followed. */
  private open(link: NoteLink): void {
    const path = ROOM_PATH.test(link.path) ? link.path : '/rooms';
    const target = roomTarget(link.target);
    if (target && path === `/r/${target.roomId}`) this.rooms.requestOpen(target);
    if (this.router) void this.router.navigateByUrl(path);
    else this.doc.defaultView?.location.assign(path);
  }

  /** The local page: says which room is in front now and every VIEWING_EVERY_MS while it is, and when none is any more. */
  private tellAppWhatIsInFront(): void {
    let said: string | null = null;
    effect(onCleanup => {
      const roomId = this.attended() ? this.rooms.openRoomId() : null;
      const api = this.plane.roomNotifications;
      if (!api?.viewing) return;
      const say = (id: string | null) => {
        said = id;
        void api.viewing?.(id).catch(() => undefined);
      };
      if (!roomId) {
        if (said !== null) say(null);
        return;
      }
      say(roomId);
      onCleanup(
        scheduleInterval(() => {
          say(roomId);
        }, VIEWING_EVERY_MS)
      );
    });
  }
}

function kindOf(item: DigestItem): NotifyKind {
  if (item.kind === 'decision') return 'decision';
  if (item.kind === 'task') return 'task';
  return item.how === 'needs-human' ? 'needs-person' : item.how;
}

/** What the room shows first when its notification is clicked. */
function targetOf(roomId: string, item: DigestItem): RoomOpenTarget {
  if (item.kind === 'decision') return { roomId, kind: 'decision', key: item.key };
  if (item.kind === 'task') return { roomId, kind: 'task', id: item.id };
  return item.threadId ? { roomId, kind: 'thread', id: item.threadId } : { roomId, kind: 'message', id: item.id };
}

/** A click's target as it came back from the notification: taken only in the shapes `targetOf` makes. */
function roomTarget(value: unknown): RoomOpenTarget | null {
  const v = value as { roomId?: unknown; kind?: unknown; id?: unknown; key?: unknown } | null;
  if (!v || typeof v !== 'object' || typeof v.roomId !== 'string' || !ROOM_ID.test(v.roomId)) return null;
  if (v.kind === 'decision' && typeof v.key === 'string' && v.key.length <= 200) return { roomId: v.roomId, kind: 'decision', key: v.key };
  if ((v.kind === 'message' || v.kind === 'thread' || v.kind === 'task') && typeof v.id === 'string' && v.id.length <= 200) return { roomId: v.roomId, kind: v.kind, id: v.id };
  return null;
}
