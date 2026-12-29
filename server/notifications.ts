/**
 * Desktop notifications (desktop-first M5): what the person device and the agents' daemon know that the person should
 * hear about while no tab is open, as a short feed only the app reads (GET /api/local/notifications, control token
 * only; the page's session token is refused). The app polls it and posts each entry as a native notification.
 *
 * What notifies (the kinds, their tiers and defaults are src/browser/notify-catalog.ts; the person's switches are in
 * notifications.json in the person folder, never on the room service):
 * - a message that mentions the person (by their member id, as the room's mention rules find it) or replies to one of
 *   their messages; every message too in a room set to `all`, and none in a room set to `off` (`mentions` by default);
 * - what the room's digest says waits on them (src/browser/attention.ts): a thread an agent marked as needing a person,
 *   a decision they have not voted on (again an hour before it closes), a task they asked for that came back;
 * - someone waiting for the person, as host, to let them in: a person, or a guest's agent. Companion requests (a device
 *   being paired) are left out: the pairing window shows those, as the join window shows the app's own requests;
 * - an agent of theirs asking them something in private (an operator request), while it waits for an answer;
 * - an agent the person operates that its watcher paused (an approval wall among the reasons) or halted, or whose new
 *   session failed to start, and one that would not answer (off the room, not listening, no check-in); and a request
 *   waiting for approval in the app (an agent asking for an identity, or binding an existing session);
 * - the person's own way into a room: let in after asking, the room closed, or removed from it; and, off unless asked
 *   for, someone joining and a decision closing;
 * - a prompt one of the person's other devices ran on this computer (remote control).
 *
 * Nothing is told about the room the local page shows while it is in front (`viewing`), nor while the person paused
 * notifications or is in their quiet hours; what is held then is dropped, not kept for later.
 *
 * Every entry is short plain text: a room's title, a sender's name and at most PREVIEW_POINTS code points of what they
 * wrote (none with previews off), with control, format (bidi, zero-width) and line-breaking characters gone, and
 * anything that looks like a path replaced. Attachments are never named. Entries coalesce per `tag` (a room's messages,
 * its join requests, its agent requests, the agents, the approvals): the first goes at once, what comes within the
 * tag's window is merged into one ("3 new mentions in Launch") that replaces it, and at most CAP_PER_MINUTE go out in a
 * minute (urgent ones aside). When what an entry told is settled (the room was read, the request answered), a
 * withdrawal follows, so the app takes the notification down.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PERSON_STATUS_FILE, RUNNER_ALIVE, readJson, replaceFile } from './browser-agent';
import { listIdentities, pathFree, readApprovals, readIdentities, recordHold } from './agents';
import { listedAgents, personHome, personRooms, personRoomStatus, roomState, roomSummary } from './person';
import { CONTROL_LOG } from './remote-control';
import { notifyLocale, notifyWords, type CountWord, type NotifyLocale, type ReachWhy, type Words } from './notify-text';
import { mentionedIds } from '../src/collab';
import { agentActivities, agentTrouble } from '../src/browser/agent-presence';
import { beforeJoining, digestMark, type DigestItem } from '../src/browser/attention';
import {
  NOTIFY_CATALOG, NOTIFY_LEVELS, defaultNotifySettings, normalizeNotifySettings, notifyAllows, notifyHeld, notifyKindOn, notifySilent,
  type NotifyKind, type NotifyLevel, type NotifySettings, type NotifyTier,
} from '../src/browser/notify-catalog';
import type { LocalEvent } from './local-api';

export { NOTIFY_LEVELS, type NotifyLevel };
/** The person's notification settings: each room's level, the switches and the language, in the person folder. */
export const NOTIFY_FILE = 'notifications.json';
/** One entry per tag per this long; what comes meanwhile is merged into the next. Urgent ones wait less. */
export const COALESCE_MS = 30_000, URGENT_COALESCE_MS = 5_000;
/** At most this many entries in any minute, across everything but the urgent; the rest wait and merge. */
export const CAP_PER_MINUTE = 10;
/** Code points of a message shown at most. */
export const PREVIEW_POINTS = 80;
/** Entries the feed keeps for the app to read. */
export const KEPT_NOTICES = 200;
/** Long polls of the feed waiting at once, and how long one may wait. */
export const MAX_WAITERS = 4, MAX_WAIT_SECONDS = 30;
/** A page's word that it shows a room counts this long: it says so again every 20 s while it does. */
export const VIEWING_MS = 35_000;
/** An agent off the room may only be reconnecting: it is told once that has held this long. */
export const REACH_GRACE_MS = 30_000;
/** A decision with a deadline asks once more this long before it closes. */
export const DECISION_REMIND_MS = 60 * 60_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

type NotifyFile = { rooms: Record<string, NotifyLevel>; settings: NotifySettings; locale: NotifyLocale };
function readNotifyFile(home: string): NotifyFile {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(join(home, NOTIFY_FILE), 'utf8')); } catch { parsed = undefined; }
  const file = (parsed && typeof parsed === 'object' ? parsed : {}) as { rooms?: unknown; settings?: unknown; locale?: unknown };
  const rooms = file.rooms && typeof file.rooms === 'object' && !Array.isArray(file.rooms)
    ? Object.fromEntries(Object.entries(file.rooms).filter(([room, level]) => UUID.test(room) && NOTIFY_LEVELS.includes(level as NotifyLevel))) as Record<string, NotifyLevel> : {};
  return { rooms, settings: normalizeNotifySettings(file.settings), locale: notifyLocale(file.locale) };
}
/** Only what the person changed is written: a file with no settings of theirs holds the rooms' levels alone, as it always did. */
const writeNotifyFile = (home: string, file: NotifyFile) => replaceFile(join(home, NOTIFY_FILE), JSON.stringify({ rooms: file.rooms,
  ...(JSON.stringify(file.settings) !== JSON.stringify(defaultNotifySettings()) ? { settings: file.settings } : {}), ...(file.locale !== 'en' ? { locale: file.locale } : {}) }, null, 2));

/** The level set for each room; anything else in the file is left out. */
export const notifySettings = (home = personHome()): Record<string, NotifyLevel> => readNotifyFile(home).rooms;
export const notifyLevel = (home: string, roomId: string): NotifyLevel => notifySettings(home)[roomId] ?? 'mentions';
/** Sets a room's level: a room on the person's list only; rooms no longer on it are dropped from the file meanwhile. */
export function setNotifyLevel(home: string, roomId: unknown, level: unknown) {
  if (typeof roomId !== 'string' || !UUID.test(roomId)) throw httpError(400, 'Use a room id.');
  if (!NOTIFY_LEVELS.includes(level as NotifyLevel)) throw httpError(400, `Use level ${NOTIFY_LEVELS.join(', ')}.`);
  const listed = new Set(personRooms(home).map(r => r.roomId));
  if (!listed.has(roomId)) throw httpError(404, 'This person is not in that room.');
  const file = readNotifyFile(home);
  const rooms = Object.fromEntries(Object.entries(file.rooms).filter(([room]) => listed.has(room) && room !== roomId));
  if (level !== 'mentions') rooms[roomId] = level as NotifyLevel;
  writeNotifyFile(home, { ...file, rooms });
  return { roomId, level: level as NotifyLevel };
}

/** The person's switches and the language their notifications are written in. */
export type NotifyPrefs = { settings: NotifySettings; locale: NotifyLocale };
export function notifyPrefs(home = personHome()): NotifyPrefs {
  const { settings, locale } = readNotifyFile(home);
  return { settings, locale };
}
/**
 * Saves the person's switches (all of them at once, as the settings page holds them) and, when given, the language.
 * Anything unknown falls back to its default, and a locked kind stays on whatever was sent.
 */
export function saveNotifyPrefs(home: string, input: { settings?: unknown; locale?: unknown }): NotifyPrefs {
  if (input.settings !== undefined && (input.settings === null || typeof input.settings !== 'object' || Array.isArray(input.settings))) throw httpError(400, 'Send the notification settings as an object.');
  const file = readNotifyFile(home);
  const next: NotifyFile = { rooms: file.rooms, settings: input.settings === undefined ? file.settings : normalizeNotifySettings(input.settings),
    locale: input.locale === undefined ? file.locale : notifyLocale(input.locale) };
  writeNotifyFile(home, next);
  return { settings: next.settings, locale: next.locale };
}
/** Pauses the notifications until `until` (epoch ms), or ends a pause with 0: the tray's Pause notifications. */
export function pauseNotifications(home: string, until: number): NotifyPrefs {
  const file = readNotifyFile(home);
  return saveNotifyPrefs(home, { settings: { ...file.settings, pausedUntil: Number.isFinite(until) && until > 0 ? until : 0 } });
}

/**
 * Characters that never reach a notification. Invisible ones (format characters: bidi controls, zero-width, tags; private
 * use, lone surrogates, variation selectors) are dropped, as the app's own text cleaning does; controls and line or
 * paragraph separators become a space.
 */
const INVISIBLE = /[\p{Cf}\p{Co}\p{Cs}᠋-᠏︀-️\u{E0100}-\u{E01EF}]/gu, BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** One line of at most `limit` code points, as plain text, cut with an ellipsis. */
export function plainLine(value: unknown, limit: number) {
  if (typeof value !== 'string') return '';
  const text = value.replace(INVISIBLE, '').replace(BREAKS, ' ').replace(/\s+/g, ' ').trim(), points = Array.from(text);
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join('').trimEnd()}…`;
}
/** What a notification shows of a message: anything that looks like a path replaced, then at most PREVIEW_POINTS code points. */
export const preview = (text: string) => plainLine(pathFree(plainLine(text, 4 * PREVIEW_POINTS)), PREVIEW_POINTS);
const name = (value: unknown, fallback: string) => plainLine(value, 40) || fallback;

/** Something to tell the person, before coalescing. */
export type NotifyItem =
  | { kind: 'mention' | 'reply' | 'message' | 'needs-person'; roomId: string; room: string | null; sender: string; text: string }
  | { kind: 'decision'; roomId: string; room: string | null; question: string; closingIn?: number }
  | { kind: 'task'; roomId: string; room: string | null; name: string; title: string }
  | { kind: 'request'; roomId: string; room: string | null; name: string; agent: boolean }
  | { kind: 'ask'; roomId: string; room: string | null; agent: string; title: string; high: boolean }
  | { kind: 'reach'; roomId: string; room: string | null; agent: string; why: ReachWhy }
  | { kind: 'admitted' | 'closed' | 'removed'; roomId: string; room: string | null }
  | { kind: 'joined'; roomId: string; room: string | null; name: string; agent: boolean }
  | { kind: 'decided'; roomId: string; room: string | null; question: string }
  | { kind: 'agent'; roomId: string; room: string | null; agent: string; state: AgentAttention; reason?: string }
  | { kind: 'approval'; approval: 'identity' | 'bind-new' | 'bind-existing'; name: string }
  | { kind: 'remote' }
  | { kind: 'test' };
export type AgentAttention = 'paused' | 'approval-wall' | 'halted' | 'failed' | 'untrusted';
/**
 * What clicking an entry opens: the room in the localhost UI, the app's Review window, its Approvals window (`app`),
 * its Remote control window or its own status window.
 */
export type NoticeTarget = { kind: 'room'; roomId: string } | { kind: 'review' } | { kind: 'app' } | { kind: 'remote' } | { kind: 'home' };
/**
 * One entry of the feed: the text of one native notification and where it leads. `tag` names what it is about: a later
 * entry with the same tag replaces it, and a withdrawal of the tag takes it down. `silent`: shown without a sound.
 */
export type Notice = { seq: number; at: string; kind: NotifyKind | 'test'; tier: NotifyTier; tag: string; title: string; body: string; count: number; target: NoticeTarget; silent: boolean };
/** What `tag` told is settled: the app takes its notification down. */
export type Withdrawal = { seq: number; at: string; withdraw: string };
export type FeedEntry = Notice | Withdrawal;
export const isNotice = (entry: FeedEntry): entry is Notice => 'title' in entry;

/** Where an item waits to be merged, and the catalogue kind it is told as. */
function slotOf(item: NotifyItem): { tag: string; kind: NotifyKind | 'test' } {
  switch (item.kind) {
    case 'mention': case 'reply': case 'message': case 'needs-person': case 'decision': case 'task': return { tag: `room:${item.roomId}`, kind: item.kind };
    case 'request': return { tag: `join:${item.roomId}`, kind: 'join-request' };
    case 'ask': return { tag: `ask:${item.roomId}`, kind: 'agent-request' };
    case 'reach': return { tag: `reach:${item.roomId}`, kind: 'agent-unreachable' };
    case 'admitted': return { tag: `admitted:${item.roomId}`, kind: 'admitted' };
    case 'closed': case 'removed': return { tag: `closed:${item.roomId}`, kind: 'room-closed' };
    case 'joined': return { tag: `joined:${item.roomId}`, kind: 'member-joined' };
    case 'decided': return { tag: `decided:${item.roomId}`, kind: 'decision-closed' };
    case 'agent': return { tag: 'agents', kind: item.state === 'untrusted' ? 'agent-security' : 'agent-stopped' };
    case 'approval': return { tag: 'approvals', kind: 'approval' };
    case 'remote': return { tag: 'remote', kind: 'remote-control' };
    case 'test': return { tag: 'test', kind: 'test' };
  }
}
const tierOf = (kind: NotifyKind | 'test'): NotifyTier => kind === 'test' ? 'for-you' : NOTIFY_CATALOG[kind].tier;

/** How many of each kind a bucket took. */
export type Counts = Partial<Record<NotifyItem['kind'], number>>;
const COUNTED: CountWord[] = ['mention', 'reply', 'needs-person', 'decision', 'task', 'message'];
/**
 * The text of one entry for what a bucket held (its last few `items`, and `counts` of all): the item itself when it was
 * one. With `previews` off it names who and where, never what was written.
 */
export function compose(items: NotifyItem[], counts: Counts, total: number, words: Words = notifyWords('en'), previews = true): Pick<Notice, 'title' | 'body' | 'count' | 'target'> {
  const last = items.at(-1)!, one = total === 1;
  const shown = (text: string) => previews ? preview(text) : '';
  if (last.kind === 'test') return { title: words.testTitle, body: words.testBody, count: 1, target: { kind: 'home' } };
  if (last.kind === 'remote') return { title: words.remoteTitle, body: words.remoteBody(total), count: total, target: { kind: 'remote' } };
  if (last.kind === 'approval') {
    if (one) return { title: words.approvalTitle(1), count: 1, target: { kind: 'app' }, body: last.approval === 'identity'
      ? words.approvalIdentity(name(last.name, words.unnamed)) : words.approvalBind(name(last.name, words.anAgent.toLowerCase())) };
    return { title: words.approvalTitle(total), body: words.approvalsBody, count: total, target: { kind: 'app' } };
  }
  if (last.kind === 'agent') {
    if (one) {
      const reason = last.reason ? plainLine(pathFree(last.reason), PREVIEW_POINTS) : '';
      return { title: words.agentTitle(name(last.agent, words.anAgent)), body: words.agentBody(last.state, name(last.room, words.aRoom), reason), count: 1, target: { kind: 'review' } };
    }
    const names = [...new Set(items.flatMap(i => i.kind === 'agent' ? [name(i.agent, words.anAgent)] : []))];
    return { title: words.agentsTitle(total), body: words.agentsBody(names.slice(0, 3), names.length > 3), count: total, target: { kind: 'review' } };
  }
  const roomId = last.roomId, room = name(last.room, words.aRoom), entry = (body: string) => ({ title: name(last.room, words.meshrooms), body, count: total, target: { kind: 'room' as const, roomId } });
  switch (last.kind) {
    case 'request':
      if (!one) return entry(words.inRoom(words.waiting(total), room));
      return entry(last.agent ? words.joinAgent(name(last.name, words.anAgent)) : words.joinPerson(name(last.name, words.someone)));
    case 'ask': return entry(one ? words.ask(name(last.agent, words.anAgent), previews ? plainLine(pathFree(last.title), PREVIEW_POINTS) : '', last.high) : words.asks(total));
    case 'reach': return entry(one ? words.reach(name(last.agent, words.anAgent), last.why) : words.reachSeveral(total));
    case 'admitted': case 'closed': case 'removed': return entry(words[last.kind]);
    case 'joined': return entry(one ? words.joined(name(last.name, last.agent ? words.anAgent : words.someone), last.agent) : words.joinedSeveral(total));
    case 'decided': return entry(one ? words.decided(shown(last.question)) : words.decidedSeveral(total));
    default: break;
  }
  if (!one) {
    const parts = COUNTED.flatMap(what => counts[what] ? [words.count(what, counts[what]!)] : []);
    return entry(words.inRoom(parts.length ? words.list(parts) : words.updates(total), room));
  }
  if (last.kind === 'decision') return entry(last.closingIn ? words.decisionClosing(shown(last.question), last.closingIn) : words.decision(shown(last.question)));
  if (last.kind === 'task') return entry(words.task(name(last.name, words.someone), shown(last.title)));
  const sender = name(last.sender, words.someone);
  if (last.kind === 'mention') return entry(words.mention(sender, shown(last.text)));
  if (last.kind === 'needs-person') return entry(words.needsPerson(sender, shown(last.text)));
  if (last.kind === 'reply') return entry(previews ? words.reply(sender, preview(last.text)) : words.replyQuiet(sender));
  return entry(previews ? words.message(sender, preview(last.text)) : words.messageQuiet(sender));
}

/** Items a bucket keeps while it waits, to name who and what: the last few. Every item is counted. */
const HELD = 5;
type Bucket = { last?: number; items: NotifyItem[]; counts: Counts; total: number; kind: NotifyKind | 'test' };
const DEFAULT_PREFS = (): NotifyPrefs => ({ settings: defaultNotifySettings(), locale: 'en' });
/**
 * The feed: items come in, entries go out, coalesced per tag and capped per minute (see the top of this file). Pure but
 * for the clock and the person's settings, so the rules are tested as they are. Entries are numbered in order; a cursor
 * is `<epoch>.<seq>`, the epoch new with every daemon, so a cursor from another one (or older than the entries kept)
 * answers `reset: true`.
 */
export class Notifier {
  readonly epoch = randomUUID().slice(0, 8);
  private seq = 0;
  private kept: FeedEntry[] = [];
  /** When each recent capped entry went out, for the cap. */
  private sent: number[] = [];
  private buckets = new Map<string, Bucket>();
  /** Tags with a notification out that no withdrawal took down yet. */
  private live = new Set<string>();
  /** Long polls waiting for the next entry (the app's, one at a time; MAX_WAITERS at most). */
  private waiters = new Set<() => void>();
  constructor(private readonly now: () => number = Date.now, private readonly prefs: () => NotifyPrefs = DEFAULT_PREFS) {}
  get cursor() { return `${this.epoch}.${this.seq}`; }
  /** Takes an item unless the person's settings hold its kind now (a switch off, a pause, quiet hours): then it is dropped. */
  add(item: NotifyItem) {
    const { tag, kind } = slotOf(item);
    if (kind !== 'test' && !notifyAllows(this.prefs().settings, kind, this.now())) return;
    const bucket = this.buckets.get(tag) ?? { items: [], counts: {}, total: 0, kind };
    bucket.items.push(item);
    if (bucket.items.length > HELD) bucket.items.shift();
    bucket.counts[item.kind] = (bucket.counts[item.kind] ?? 0) + 1;
    bucket.total++;
    bucket.kind = kind;
    this.buckets.set(tag, bucket);
    this.flush();
  }
  /** Sends what may go now: a bucket whose last entry is its window old, while the minute's cap allows. The daemon calls it every second. */
  flush() {
    const now = this.now();
    this.sent = this.sent.filter(at => now - at < 60_000);
    const due: [string, Bucket][] = [];
    for (const [tag, bucket] of this.buckets) {
      const ready = bucket.last === undefined || now - bucket.last >= (tierOf(bucket.kind) === 'urgent' ? URGENT_COALESCE_MS : COALESCE_MS);
      if (!bucket.total) { if (bucket.last === undefined || now - bucket.last >= COALESCE_MS) this.buckets.delete(tag); continue; }
      if (ready) due.push([tag, bucket]);
    }
    // Under the cap, what never went out (or went out longest ago) goes first, so a busy room can't starve the others.
    due.sort(([, a], [, b]) => (a.last ?? -Infinity) - (b.last ?? -Infinity));
    let posted = false;
    const { settings, locale } = due.length ? this.prefs() : DEFAULT_PREFS();
    for (const [tag, bucket] of due) {
      const tier = tierOf(bucket.kind), urgent = tier === 'urgent';
      if (!urgent && this.sent.length >= CAP_PER_MINUTE) continue;
      this.keep({ ...compose(bucket.items, bucket.counts, bucket.total, notifyWords(locale), settings.previews), kind: bucket.kind, tier, tag, silent: notifySilent(settings, tier),
        seq: ++this.seq, at: new Date(now).toISOString() });
      if (!urgent) this.sent.push(now);
      this.live.add(tag);
      this.buckets.set(tag, { last: now, items: [], counts: {}, total: 0, kind: bucket.kind });
      posted = true;
    }
    if (posted) this.wake();
  }
  /** What `tag` told is settled: what still waits there is dropped, and a notification that went out is taken down. */
  withdraw(tag: string) {
    const bucket = this.buckets.get(tag);
    if (bucket?.total) this.buckets.set(tag, { ...bucket, items: [], counts: {}, total: 0 });
    if (!this.live.delete(tag)) return;
    this.keep({ seq: ++this.seq, at: new Date(this.now()).toISOString(), withdraw: tag });
    this.wake();
  }
  private keep(entry: FeedEntry) {
    this.kept.push(entry);
    if (this.kept.length > KEPT_NOTICES) this.kept.splice(0, this.kept.length - KEPT_NOTICES);
  }
  private wake() { for (const wake of [...this.waiters]) wake(); }
  /**
   * `since`, waiting up to `waitMs` for an entry when there is none yet (a long poll, as the events feed has), so the app
   * asks about twice a minute instead of every few seconds. At most MAX_WAITERS wait at once; past that, 429.
   */
  async wait(after: string | null, waitMs: number, signal?: AbortSignal) {
    const first = this.since(after);
    if (first.notifications.length || 'reset' in first || after === null || after === '' || waitMs <= 0 || signal?.aborted) return first;
    if (this.waiters.size >= MAX_WAITERS) throw httpError(429, 'Too many notification requests are waiting.');
    await new Promise<void>(done => {
      const finish = () => { clearTimeout(timer); this.waiters.delete(finish); signal?.removeEventListener('abort', finish); done(); };
      const timer = setTimeout(finish, waitMs);
      this.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
    return this.since(after);
  }
  get waiting() { return this.waiters.size; }
  /** Entries after `after` (at most 50); none for no cursor, with the cursor to start from. */
  since(after: string | null) {
    if (after === null || after === '') return { cursor: this.cursor, notifications: [] as FeedEntry[] };
    const match = /^([a-f0-9]{8})\.(\d{1,15})$/.exec(after);
    if (!match) throw httpError(400, 'Use after with the cursor from an earlier answer.');
    const seq = Number(match[2]);
    if (match[1] !== this.epoch || seq > this.seq || (this.kept.length > 0 && seq < this.kept[0].seq - 1)) return { cursor: this.cursor, notifications: [] as FeedEntry[], reset: true };
    const notifications = this.kept.filter(n => n.seq > seq).slice(0, 50);
    return { cursor: notifications.length ? `${this.epoch}.${notifications.at(-1)!.seq}` : after, notifications };
  }
}

/** The watcher's own words for a pause at an approval wall (agent-watch.ts), told apart from other pauses. */
const APPROVAL_WALL = /approval/i;
/** The daemon's words for a binding whose file changed after `watch` authorised it (agent-daemon.ts UNTRUSTED_OFF). */
const UNTRUSTED = /changed outside watch/i;
const stampOf = (path: string) => { try { const s = statSync(path); return `${s.mtimeMs}:${s.size}`; } catch { return ''; } };
/** Message ids the event feed already told, so the digest doesn't tell the same message again. */
const TOLD_KEPT = 500;
/** What the app needs of the person's settings for the notices it writes itself (agents live, an update, the service). */
export type AppNotifyPrefs = { locale: NotifyLocale; enabled: boolean; held: boolean; pausedUntil: number; badge: boolean; silent: boolean; kinds: { 'agents-live': boolean; update: boolean; service: boolean } };

/**
 * Where the items come from: the local API's event feed (new messages, already diffed per room, and which rooms
 * changed), each room's status as the person device's runner keeps it (who waits to join), its digest and its private
 * agent requests, and the person's agents and approvals, read every few seconds.
 */
export class NotificationWatch {
  readonly notifier: Notifier;
  private requests = new Map<string, { stamp: string; seen: Set<string> }>();
  private asks = new Map<string, { stamp: string; seen: Set<string>; until: number }>();
  private agents?: Map<string, AgentAttention | ''>;
  /** `<room>:<member>` of the agents this computer runs: their trouble is the watcher's to tell (`agentStates`). */
  private ownAgents = new Set<string>();
  private approvals = new Set<string>();
  /** What each room's digest held when last read, by seen mark: what is new since is told. */
  private digests = new Map<string, Map<string, DigestItem>>();
  private openDecisions = new Map<string, Map<string, string>>();
  private reminded = new Set<string>();
  /** Rooms something changed in, and when: read again once they settle for a second. */
  private dirty = new Map<string, number>();
  private states = new Map<string, string>();
  private memberIds = new Map<string, Set<string>>();
  private reach?: Map<string, { kind: ReachWhy | ''; since: number; told: boolean }>;
  /** The room each page session shows in front, and when it last said so. */
  private viewers = new Map<string, { roomId: string; at: number }>();
  private told: string[] = [];
  private controlLog?: number;
  private ticks = 0;
  private cached?: { stamp: string; prefs: NotifyPrefs };
  constructor(private readonly home = personHome(), private readonly now: () => number = Date.now) {
    this.notifier = new Notifier(now, () => this.prefs());
  }

  /** The person's settings, read again only when the file changed. */
  prefs(): NotifyPrefs {
    const stamp = stampOf(join(this.home, NOTIFY_FILE));
    if (this.cached?.stamp !== stamp) this.cached = { stamp, prefs: notifyPrefs(this.home) };
    return this.cached.prefs;
  }
  /** What the app goes by for the notices it writes itself. */
  appPrefs(): AppNotifyPrefs {
    const { settings, locale } = this.prefs(), now = this.now();
    return { locale, enabled: settings.enabled, held: notifyHeld(settings, now), pausedUntil: settings.pausedUntil > now ? settings.pausedUntil : 0, badge: settings.badge,
      silent: notifySilent(settings, 'info'), kinds: { 'agents-live': notifyKindOn(settings, 'agents-live'), update: notifyKindOn(settings, 'update'), service: notifyKindOn(settings, 'service') } };
  }
  /** A page says which room it shows in front (or none): nothing about that room is told meanwhile. */
  viewing(session: string, roomId: unknown) {
    if (typeof roomId === 'string' && UUID.test(roomId)) this.viewers.set(session, { roomId, at: this.now() });
    else this.viewers.delete(session);
  }
  private inFront(roomId: string) {
    const now = this.now();
    for (const [session, view] of this.viewers) {
      if (now - view.at > VIEWING_MS) this.viewers.delete(session);
      else if (view.roomId === roomId) return true;
    }
    return false;
  }
  /** One notification through the whole path, for the settings page's "Send a test notification". */
  test() { this.notifier.add({ kind: 'test' }); }

  /** A local API event: a new message may notify; anything else of a room makes its digest worth reading again. */
  event(event: LocalEvent) {
    if (event.type === 'rooms') return;
    this.dirty.set(event.roomId, this.dirty.get(event.roomId) ?? this.now());
    if (event.type === 'members') { this.membersChanged(event.roomId, event.state, event.members); return; }
    // What was written before the person joined, handed to them later, is there to be read: it is no news.
    if (event.type !== 'message' || event.message.own || event.message.earlier) return;
    const listed = listedAgents(this.home).find(r => r.room.roomId === event.roomId);
    if (!listed || roomState(listed.agent).state !== 'joined') return;
    const level = notifyLevel(this.home, event.roomId);
    if (level === 'off' || this.inFront(event.roomId)) return;
    const { memberId, members, title } = listed.agent.members(), message = event.message;
    if (!memberId) return;
    const participants = members.map(m => ({ id: m.id, name: m.name, role: m.role ?? 'human' as const }));
    const mention = mentionedIds(message.text, participants).includes(memberId);
    const reply = !mention && !!message.replyTo && listed.agent.messages().find(m => m.packet.body.id === message.replyTo)?.packet.body.memberId === memberId;
    const kind = mention ? 'mention' as const : reply ? 'reply' as const : level === 'all' ? 'message' as const : undefined;
    if (!kind) return;
    this.told.push(message.id);
    if (this.told.length > TOLD_KEPT) this.told.splice(0, this.told.length - TOLD_KEPT);
    this.notifier.add({ kind, roomId: event.roomId, room: title ?? null, sender: message.author, text: message.text });
  }

  /** Once a second: who waits to join, the agents' requests, the rooms that changed; every fifth, the slower reads; then whatever may go out. */
  poll() {
    const quietly = (read: () => void) => { try { read(); } catch { /* A room being written is read again next time. */ } };
    quietly(() => this.waiting());
    quietly(() => this.asking());
    quietly(() => this.rooms());
    if (this.ticks++ % 5 === 0) {
      quietly(() => this.agentStates());
      quietly(() => this.approvalsWaiting());
      quietly(() => this.unreachable());
      quietly(() => this.closingSoon());
      quietly(() => this.remoteTurns());
    }
    this.notifier.flush();
  }

  /** People and guests' agents waiting for the person, as host, in each room: each request once, when first seen. */
  private waiting() {
    const listed = listedAgents(this.home), ids = new Set(listed.map(r => r.room.roomId));
    for (const key of this.requests.keys()) if (!ids.has(key)) this.requests.delete(key);
    for (const { room, agent } of listed) {
      const stamp = stampOf(join(agent.dir, PERSON_STATUS_FILE));
      const known = this.requests.get(room.roomId);
      if (known?.stamp === stamp) continue;
      const status = personRoomStatus(agent), { memberId, title } = agent.members();
      const pending = memberId && status?.ownerId === memberId ? (status.requests ?? []).filter(r => r.state === 'pending' && (r.kind === 'person' || r.kind === 'agent')) : [];
      for (const request of pending) if (!known?.seen.has(request.id))
        this.notifier.add({ kind: 'request', roomId: room.roomId, room: title ?? status?.title ?? null, name: request.name, agent: request.kind === 'agent' });
      // Everyone was let in, declined or gave up: nothing left to open the room for.
      if (known?.seen.size && !pending.length) this.notifier.withdraw(`join:${room.roomId}`);
      this.requests.set(room.roomId, { stamp, seen: new Set(pending.map(r => r.id)) });
    }
  }

  /**
   * The private requests the person's agents sent them (operator requests, kept by each room's runner): each once
   * while it waits, also those waiting at the start, since they expire. Answered, cancelled or expired, it is taken down.
   */
  private asking() {
    const listed = listedAgents(this.home), ids = new Set(listed.map(r => r.room.roomId)), now = this.now();
    for (const key of this.asks.keys()) if (!ids.has(key)) this.asks.delete(key);
    for (const { room, agent } of listed) {
      const stamp = stampOf(join(agent.dir, 'operator-requests.json'));
      const known = this.asks.get(room.roomId);
      // Unchanged, and nothing told there is due to expire: nothing to read.
      if (known?.stamp === stamp && !(known.seen.size && now >= known.until)) continue;
      if (!stamp) { if (known?.seen.size) this.notifier.withdraw(`ask:${room.roomId}`); this.asks.set(room.roomId, { stamp, seen: new Set(), until: 0 }); continue; }
      const { memberId, title, members } = agent.members();
      const pending = memberId ? agent.operatorRequestStore(now).snapshot(now).pending.filter(r => r.request.operatorId === memberId && !r.suppressed) : [];
      for (const { request } of pending) if (!known?.seen.has(request.requestId))
        this.notifier.add({ kind: 'ask', roomId: room.roomId, room: title ?? null, agent: members.find(m => m.id === request.agentMemberId)?.name ?? '', title: request.title, high: request.risk === 'high' });
      if (known?.seen.size && !pending.length) this.notifier.withdraw(`ask:${room.roomId}`);
      this.asks.set(room.roomId, { stamp, seen: new Set(pending.map(r => r.request.requestId)), until: Math.min(...pending.map(r => r.request.expiresAt), Infinity) });
    }
  }

  /** A room's state or roster changed: the person's own way in or out, and who joined. */
  private membersChanged(roomId: string, state: string, members: { id: string; name: string; role: string; self: boolean }[]) {
    const before = this.states.get(roomId), ids = new Set(members.map(m => m.id)), known = this.memberIds.get(roomId);
    this.states.set(roomId, state);
    if (state === 'joined') this.memberIds.set(roomId, ids);
    if (before === undefined || before === state && state !== 'joined') return;
    const room = listedAgents(this.home).find(r => r.room.roomId === roomId)?.agent.members().title ?? null;
    if (before === 'waiting' && state === 'joined') this.notifier.add({ kind: 'admitted', roomId, room });
    else if (before === 'joined' && (state === 'closed' || state === 'removed')) this.notifier.add({ kind: state, roomId, room });
    else if (before === 'joined' && state === 'joined' && known && !this.inFront(roomId))
      for (const member of members) if (!known.has(member.id) && !member.self) this.notifier.add({ kind: 'joined', roomId, room, name: member.name, agent: member.role === 'agent' });
  }

  /**
   * The rooms: one seen for the first time gives its baseline (what it holds then is not news); one that changed is
   * read again once it has settled for a second. What its digest gained since is told, and once the person has read
   * the room to its end, the room's notification is taken down.
   */
  private rooms() {
    const listed = listedAgents(this.home), ids = new Set(listed.map(r => r.room.roomId)), now = this.now();
    for (const map of [this.digests, this.openDecisions, this.states, this.memberIds, this.dirty]) for (const key of [...map.keys()]) if (!ids.has(key)) map.delete(key);
    for (const { room, agent } of listed) {
      const roomId = room.roomId, first = !this.states.has(roomId);
      if (first) {
        const state = roomState(agent).state;
        this.states.set(roomId, state);
        if (state === 'joined') this.memberIds.set(roomId, new Set(agent.members().members.map(m => m.id)));
      }
      const since = this.dirty.get(roomId);
      if (!first && (since === undefined || now - since < 1_000)) continue;
      this.dirty.delete(roomId);
      if (this.states.get(roomId) !== 'joined' && roomState(agent).state !== 'joined') continue;
      const summary = roomSummary(room, agent, now), title = summary.title;
      if (summary.unread === 0) this.notifier.withdraw(`room:${roomId}`);
      const before = this.digests.get(roomId), next = new Map((summary.needs ?? []).map(item => [digestMark(item), item] as const));
      this.digests.set(roomId, next);
      const front = this.inFront(roomId);
      if (before && !front) for (const [mark, item] of next) if (!before.has(mark)) this.digestItem(roomId, title, item, now);
      // Decisions that closed since the room was last read.
      const decisions = agent.decisions(), open = new Map(decisions.filter(d => d.state === 'open').map(d => [d.key, d.question] as const)), wasOpen = this.openDecisions.get(roomId);
      const self = agent.members(), joinedAt = self.members.find(m => m.id === self.memberId)?.joinedAt;
      if (wasOpen && !front) for (const d of decisions) if (d.state === 'closed' && wasOpen.has(d.key) && !beforeJoining(d.updatedAt, joinedAt)) this.notifier.add({ kind: 'decided', roomId, room: title, question: d.question });
      this.openDecisions.set(roomId, open);
    }
  }
  private digestItem(roomId: string, room: string | null, item: DigestItem, now: number) {
    if (item.earlier) return;
    if (item.kind === 'message') {
      // A mention or a reply was told as it arrived (`event`), and so was a thread's call for a person that also mentions them.
      if (item.how !== 'needs-human' || this.told.includes(item.id)) return;
      this.notifier.add({ kind: 'needs-person', roomId, room, sender: item.name, text: item.excerpt ?? '' });
    } else if (item.kind === 'decision') {
      const left = item.closesAt === null ? Infinity : item.closesAt - now;
      if (left <= DECISION_REMIND_MS) this.reminded.add(item.key);
      this.notifier.add({ kind: 'decision', roomId, room, question: item.question });
    } else this.notifier.add({ kind: 'task', roomId, room, name: item.name, title: item.title });
  }
  /** A decision the person has not voted on that closes within the hour: told once more. */
  private closingSoon() {
    const now = this.now();
    for (const [roomId, items] of this.digests) for (const item of items.values()) {
      if (item.kind !== 'decision' || item.closesAt === null || this.reminded.has(item.key)) continue;
      const left = item.closesAt - now;
      if (left <= 0 || left > DECISION_REMIND_MS) continue;
      this.reminded.add(item.key);
      if (this.inFront(roomId)) continue;
      const room = listedAgents(this.home).find(r => r.room.roomId === roomId)?.agent.members().title ?? null;
      this.notifier.add({ kind: 'decision', roomId, room, question: item.question, closingIn: Math.max(1, Math.round(left / 60_000)) });
    }
  }

  /**
   * The person's agents: one that newly needs attention (its watcher paused or halted it, or its new session failed)
   * notifies once. What stood at the daemon's start is the baseline: the app's start notice lists it.
   */
  private agentStates() {
    const next = new Map<string, AgentAttention | ''>(), own = new Set<string>();
    for (const identity of listIdentities(this.home)) for (const room of identity.rooms) {
      const b = room.binding;
      if (room.memberId) own.add(`${room.roomId}:${room.memberId}`);
      const state: AgentAttention | '' = b.state === 'failed' ? 'failed' : b.pausedInApp ? '' : b.wakes === 'halted' ? 'halted'
        : b.wakes === 'paused' ? (APPROVAL_WALL.test(b.why ?? '') ? 'approval-wall' : 'paused')
          : b.wakes === 'off' && UNTRUSTED.test(b.offReason ?? '') ? 'untrusted' : '';
      const key = `${identity.id}:${room.roomId}`;
      next.set(key, state);
      // What the watcher holds the wakes for is kept in the agent's record from the first time it is seen.
      const held = b.hold;
      if (held) void recordHold(this.home, identity.id, room.roomId, held).catch(() => { /* Tried again in a few seconds. */ });
      if (this.agents && state && this.agents.get(key) !== state)
        this.notifier.add({ kind: 'agent', roomId: room.roomId, room: room.title, agent: identity.name, state,
          ...(state === 'failed' ? (b.error ? { reason: b.error } : {}) : state === 'untrusted' ? {} : b.why ? { reason: b.why } : {}) });
    }
    this.agents = next;
    this.ownAgents = own;
  }

  /**
   * Agents the person operates that would not answer (src/browser/agent-presence.ts), in rooms whose runner is up:
   * off the room for REACH_GRACE_MS, not listening, or quiet since the middle of work. Each absence is told once; what
   * stood at the start is the baseline. Agents the room service can wake are left out (their session need not be
   * there), and so are this computer's own, whose watcher says more (`agentStates`).
   */
  private unreachable() {
    const now = this.now(), next = new Map<string, { kind: ReachWhy | ''; since: number; told: boolean }>(), first = !this.reach;
    for (const { room, agent } of listedAgents(this.home)) {
      const proof = readJson<{ at?: unknown } | undefined>(join(agent.dir, RUNNER_ALIVE), undefined);
      if (typeof proof?.at !== 'number' || now - proof.at >= 15_000) continue;
      const status = personRoomStatus(agent), { memberId, members, title } = agent.members();
      if (!status || !memberId) continue;
      const devices = status.devices ?? [], wakeable = new Set(devices.filter(d => d.wakeable).map(d => d.memberId));
      const mine = members.filter(m => m.role === 'agent' && m.operatorId === memberId && !wakeable.has(m.id) && !this.ownAgents.has(`${room.roomId}:${m.id}`));
      if (!mine.length) continue;
      const activities = agentActivities(mine, devices, status.connected ?? [], status.activity ?? {}, now);
      let troubled = 0;
      for (const member of mine) {
        const activity = activities.get(member.id), kind: ReachWhy | '' = (activity && agentTrouble(activity)?.kind) ?? '';
        const key = `${room.roomId}:${member.id}`, before = this.reach?.get(key);
        const entry = before?.kind === kind ? before : { kind, since: now, told: first };
        next.set(key, entry);
        if (!kind) continue;
        troubled++;
        if (entry.told || ((kind === 'offline' || kind === 'relay-only') && now - entry.since < REACH_GRACE_MS)) continue;
        entry.told = true;
        this.notifier.add({ kind: 'reach', roomId: room.roomId, room: title ?? null, agent: member.name, why: kind });
      }
      if (!troubled) this.notifier.withdraw(`reach:${room.roomId}`);
    }
    this.reach = next;
  }

  /** Requests waiting for the person's approval in the app: each once, when first seen (also those waiting at the start). */
  private approvalsWaiting() {
    const waiting = readApprovals(this.home), names = new Map(readIdentities(this.home).map(i => [i.id, i.name]));
    for (const approval of waiting) if (!this.approvals.has(approval.id))
      this.notifier.add({ kind: 'approval', approval: approval.kind, name: approval.kind === 'identity' ? approval.name : names.get(approval.identityId) ?? '' });
    if (this.approvals.size && !waiting.length) this.notifier.withdraw('approvals');
    this.approvals = new Set(waiting.map(a => a.id));
  }

  /** Prompts the person's other devices ran here since the last look: the lines control.log gained that start a turn. */
  private remoteTurns() {
    const file = join(this.home, CONTROL_LOG);
    let size = 0; try { size = statSync(file).size; } catch { /* No remote turn was ever run. */ }
    const from = this.controlLog;
    this.controlLog = size;
    // The first look is the baseline, and a log that shrank was rotated: its start is read from the next look on.
    if (from === undefined || size <= from) return;
    const length = Math.min(size - from, 256 * 1024), buffer = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
    for (const line of buffer.toString('utf8').split('\n')) {
      let entry: { outcome?: unknown } | undefined; try { entry = JSON.parse(line); } catch { entry = undefined; }
      if (entry?.outcome === 'running') this.notifier.add({ kind: 'remote' });
    }
  }
}
