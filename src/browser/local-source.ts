/**
 * The page the desktop app serves on 127.0.0.1: a thin client of the machine's person device (server/person.ts), which
 * the daemon runs. Everything goes through the local API (server/local-api.ts) with the session token this page got
 * for its one-time ticket, kept in sessionStorage (this origin's, port included) and sent as a bearer token. No cookie,
 * no key here: the person device signs, connects, stores and keeps presence, with or without this page.
 *
 * What changes reaches the page through the API's events long poll; the open room is then read again (its view). The
 * room's shared documents are the person device's too (local-room-vfs.ts): a `vfs` event reads what changed in them.
 */
import { foldBoard, type TaskBody } from './board';
import { domainError, type DomainErrorCode } from './errors';
import type { DecisionBody, VoteBody } from './decisions';
import type { ActivityRecord } from './activity';
import { autoFetchFiles, retainedFiles } from './files';
import type { FileView, SavedMessage } from './peers';
import type { ReactionChip } from './reactions';
import { retractedStub, type RetractBody } from './retractions';
import type { RoleLease, RoleOptIn } from './roles';
import type { TopicCurationOpBody } from './topic-curation';
import type { AuditRoomInput, AuditVfsCommitInput } from './audit-trail';
import { messageKey } from './history-sync';
import type { RecentRoom } from './background';
import type { UnreadCount, Waiting } from './unread';
import type { AttentionDigest } from './attention';
import type { BrowserDevice, RoomStatus } from './protocol';
import type { HarnessScan, LocalAgent, LocalAgents, MessageNotificationLevel, RoomAction, RoomEvents, RoomNotifications, RoomSession, RoomSource, SessionListing } from './source';
import { localRoomVfs } from './local-room-vfs';

const TOKEN_KEY = 'meshrooms:local-session';
const SIGN_IN = 'Open Meshrooms and choose Open your rooms to sign in again. Keep this tab open if you have an unsent draft.';
/** The page's routes on the local origin; another path is never navigated to. */
type RoomSummary = { roomId: string; origin: string; title: string | null; state: string; unread: number; mentions: number; waiting?: Waiting[]; memberId?: string; needs?: unknown };
type PersonStatus = Omit<RoomStatus, 'devices' | 'signals' | 'iceServers'> & { devices?: (BrowserDevice & { online: boolean })[]; connected: string[]; activity: Record<string, ActivityRecord> };
type View = {
  roomId: string; origin: string; title: string | null; state: 'joined' | 'waiting' | 'declined' | 'expired' | 'closed' | 'removed' | 'starting'; code?: string; reason?: string;
  memberId: string | null; status: PersonStatus | null; messages: SavedMessage[]; deleted: string[]; more: boolean; taskOps: TaskBody[]; decisionOps: (DecisionBody | VoteBody)[];
  reactions: ReactionChip[]; retractOps?: RetractBody[]; topicCurationOps?: TopicCurationOpBody[];
  topicCurationMembers?: { id: string; role: 'human' | 'agent' }[]; topicCurationFormer?: { id: string; role?: 'human' | 'agent' }[];
  files: Record<string, { held: boolean; transfer?: FileView['transfer'] }>; read: { id?: string; at: number };
};
type LocalEvent = { type: 'message' | 'members' | 'room' | 'vfs'; roomId: string } | { type: 'rooms'; roomIds: string[] };
export type ApiFailure = Error & { status?: number };

function storedToken() { try { return sessionStorage.getItem(TOKEN_KEY) ?? undefined; } catch { return undefined; } }

export class LocalSource implements RoomSource {
  readonly isLocal = true;
  readonly label = 'Meshrooms on this computer';
  readonly notifications: RoomNotifications = {
    read: async roomId => (await this.call<{ level: MessageNotificationLevel }>(`/api/local/rooms/${roomId}/notify`)).level,
    save: async (roomId, level) => (await this.call<{ level: MessageNotificationLevel }>(`/api/local/rooms/${roomId}/notify`, { method: 'POST', json: { level } })).level,
  };
  /** The agent routes of the local API (server/local-agents.ts), with this page's session token. */
  readonly agents: LocalAgents = {
    apps: () => this.call('/api/local/agent-apps', { timeout: 30_000 }),
    deliveries: () => this.call('/api/local/agent-apps/deliveries'),
    configureApp: async (harness, preference) => { await this.call(`/api/local/agent-apps/${harness}`, { method: 'POST', json: preference }); },
    resolveDelivery: async (id, action) => { await this.call(`/api/local/agent-apps/deliveries/${id}`, { method: 'POST', json: { action } }); },
    list: () => this.call<{ agents: LocalAgent[]; approvalsWaiting: number }>('/api/local/agents'),
    harnesses: async () => (await this.call<{ harnesses: HarnessScan[] }>('/api/local/harnesses', { timeout: 30_000 })).harnesses,
    sessions: harness => this.call<SessionListing>(`/api/local/harnesses/${harness}/sessions`, { timeout: 30_000 }),
    create: async input => (await this.call<{ agent: LocalAgent }>('/api/local/agents', { method: 'POST', json: input })).agent,
    remove: async id => { await this.call(`/api/local/agents/${id}`, { method: 'DELETE' }); },
    // The person device makes the agent link and the daemon redeems it: a round trip or two to the room service.
    putIntoRoom: (roomId, identity) => this.call(`/api/local/rooms/${roomId}/agents`, { method: 'POST', json: { identity }, timeout: 60_000 }),
    bind: async (roomId, member, session) => {
      try { return await this.call<{ state: 'bound' | 'starting' }>(`/api/local/rooms/${roomId}/agents/${member}/bind`, { method: 'POST', json: { session }, timeout: 60_000 }); }
      catch (error) { if ((error as { approval?: string }).approval === 'pending') return { approval: 'pending' as const }; throw error; }
    },
    unbind: (roomId, member) => this.call(`/api/local/rooms/${roomId}/agents/${member}/unbind`, { method: 'POST', json: {}, timeout: 60_000 }),
  };
  private token = storedToken();
  private signIn?: Promise<void>;
  private rooms: RoomSummary[] = [];
  private listeners = new Set<{ change(events: LocalEvent[], reset: boolean): void; failed?(error: ApiFailure): void }>();
  private polling = false;
  private avatars = new Map<string, string | Promise<void>>();
  private avatarRoomGen = new Map<string, number>();
  /** `ticket`: the one-time ticket from the link the app opened (#access=…), exchanged once for a session token. */
  constructor(ticket?: string | null) {
    if (ticket) this.signIn = this.exchange(ticket);
  }
  private async exchange(ticket: string) {
    let response: Response;
    try { response = await fetch('/api/local/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(10_000) }); }
    catch { throw domainError('local-sign-in-link-failed', `This sign-in link could not be used. ${SIGN_IN}`, { status: 401 }); }
    const result = await response.json().catch(() => ({})) as { token?: string; error?: string };
    // A link already used (a reload of it) is fine while this tab still holds its session.
    if (!response.ok || typeof result.token !== 'string') { if (this.token) return; throw domainError('local-session-expired', SIGN_IN, { status: 401 }); }
    this.token = result.token;
    try { sessionStorage.setItem(TOKEN_KEY, result.token); } catch { /* Kept in memory: a reload signs in again from the app. */ }
  }
  /** One request to the local API, with the session token; JSON in and out unless `raw`. */
  private async call<T>(path: string, init: RequestInit & { json?: unknown; timeout?: number } = {}): Promise<T> {
    await this.signIn;
    if (!this.token) throw domainError('local-session-expired', SIGN_IN, { status: 401 });
    const { json, timeout = 15_000, ...rest } = init;
    let response: Response;
    try {
      response = await fetch(path, { ...rest, signal: rest.signal ?? AbortSignal.timeout(timeout), headers: { Authorization: `Bearer ${this.token}`, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...rest.headers as Record<string, string> },
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
    } catch (error) {
      if ((error as DOMException)?.name === 'AbortError' && rest.signal?.aborted) throw error;
      throw domainError('local-daemon-unreachable', 'Meshrooms on this computer does not answer. Check that the app is running.');
    }
    if (response.status === 401) {
      this.token = undefined; try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* Not kept. */ }
      const error = domainError('local-session-expired', SIGN_IN, { status: 401 });
      for (const listener of [...this.listeners]) listener.failed?.(error);
    }
    const result = await response.json().catch(() => ({})) as T & { error?: string; code?: unknown; approval?: unknown };
    // `code`: a room service's reason (an invite code it wants), passed on by the local API. `approval`: the request
    // was filed for the person to approve in the app (binding an existing session), which the page shows as waiting.
    if (!response.ok) {
      const code = response.status === 401
        ? ('local-session-expired' satisfies DomainErrorCode)
        : typeof result.code === 'string'
          ? result.code
          : ('local-request-failed' satisfies DomainErrorCode);
      throw Object.assign(new Error(response.status === 401 ? SIGN_IN : result.error || 'Meshrooms on this computer could not do that.'),
        { status: response.status, code, ...(result.approval === 'pending' ? { approval: 'pending' } : {}) });
    }
    // Another request can reject the session while this answer is in flight. A late success must not restore a stale
    // green connection after the event poll has stopped for sign-in.
    if (!this.token) throw domainError('local-session-expired', SIGN_IN, { status: 401 });
    return result;
  }
  private async blob(path: string) {
    await this.signIn;
    const response = await fetch(path, { headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw domainError('local-blob-unavailable', 'Not available.');
    return response.blob();
  }

  /** The events long poll, shared by everything on the page while anything listens. */
  private subscribe(change: (events: LocalEvent[], reset: boolean) => void, failed?: (error: ApiFailure) => void) {
    const listener = { change, failed };
    this.listeners.add(listener);
    if (!this.polling) void this.poll();
    return () => { this.listeners.delete(listener); };
  }
  private async poll() {
    this.polling = true;
    let cursor = '', recovering = false;
    try {
      while (this.listeners.size) {
        try {
          const answer = await this.call<{ cursor: string; events: LocalEvent[]; reset?: boolean }>(`/api/local/events?after=${encodeURIComponent(cursor)}&wait=${cursor ? 25 : 0}`, { timeout: 40_000 });
          const first = !cursor;
          cursor = answer.cursor;
          // The first answer only sets the cursor: whatever changed before it is read again from here, so nothing falls
          // between a page's first read and its first event.
          if (answer.events.length || answer.reset || first || recovering) for (const listener of [...this.listeners]) listener.change(answer.events, !!answer.reset || first || recovering);
          recovering = false;
          if (first) continue;
        } catch (error) {
          recovering = true;
          for (const listener of [...this.listeners]) listener.failed?.(error as ApiFailure);
          if ((error as ApiFailure).status === 401) return;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
    } finally { this.polling = false; }
  }
  private recent(): RecentRoom[] { return this.rooms.map(r => ({ id: r.roomId, title: r.title ?? 'Room' })); }
  private async loadRooms() {
    this.rooms = (await this.call<{ rooms: RoomSummary[] }>('/api/local/rooms')).rooms;
    return this.recent();
  }

  async start() {
    const name = await this.readPref<string>('display-name') || '';
    return { deviceId: 'local', recent: await this.loadRooms(), name };
  }
  /** Whether the room service new rooms are made on asks for an invite code, and its current agent bridge (the person device asks it). */
  async health() {
    const service = await this.call<{ origin: string; inviteRequired?: boolean; currentAgentVersion?: string }>('/api/local/service');
    return { roomService: service.origin, ...(service.inviteRequired === true ? { inviteRequired: true } : {}),
      ...(typeof service.currentAgentVersion === 'string' ? { currentAgentVersion: service.currentAgentVersion } : {}) };
  }
  async room(roomId: string) {
    const view = await this.call<View>(`/api/local/rooms/${roomId}/view?limit=1`);
    return view.state === 'closed' ? { closed: view.reason || 'The host closed this room.' } : { title: view.title ?? 'Room' };
  }
  async command(action: RoomAction, roomId: string, payload: Record<string, unknown> = {}) {
    // A new room is the person device's: it creates it on its room service, and hosts it from then on.
    if (action === 'create') {
      const { name, title, invite } = payload as { name?: string; title?: string; invite?: string };
      const made = await this.call<Record<string, unknown>>('/api/local/rooms', { method: 'POST', json: { roomId, name, title, ...(invite ? { invite } : {}) }, timeout: 30_000 });
      await this.loadRooms().catch(() => {});
      return made;
    }
    if (action === 'status') throw domainError('local-status-unsupported', 'The person device on this computer polls its rooms itself.');
    return this.call<Record<string, unknown>>(`/api/local/rooms/${roomId}/command`, { method: 'POST', json: { action, payload } });
  }
  async forget(roomId: string) { this.revokeRoomAvatars(roomId); await this.loadRooms().catch(() => {}); return this.recent().filter(r => r.id !== roomId); }
  counts() {
    return Object.fromEntries(this.rooms.map(r => [r.roomId, { unread: r.unread, mentions: r.mentions, ...(r.waiting?.length ? { waiting: r.waiting } : {}) } satisfies UnreadCount]));
  }
  /** What may need the person in each room, as the person device worked it out with the room list. Its check is fetched on first use. */
  async digests() {
    const { isDigest } = await import('./attention');
    const out: Record<string, AttentionDigest> = {};
    for (const r of this.rooms) {
      const digest = { memberId: r.memberId, items: r.needs };
      if (isDigest(digest)) out[r.roomId] = digest;
    }
    return out;
  }
  watch(_deviceId: string, _openRoom: string, on: { counts(counts: Record<string, UnreadCount>): void; recent(rooms: RecentRoom[]): void; digests?(digests: Record<string, AttentionDigest>): void }) {
    let timer: ReturnType<typeof setTimeout> | undefined, stopped = false, dirtyWhileHidden = false;
    let lastRecentJson = '', lastCountsJson = '', lastDigestsJson = '';
    const emitDigests = () => {
      const onDigests = on.digests;
      if (!onDigests) return;
      void this.digests().then(next => {
        const json = JSON.stringify(next);
        if (stopped || json === lastDigestsJson) return;
        lastDigestsJson = json;
        onDigests(next);
      }).catch(() => { /* The check could not be fetched: the next change tries again. */ });
    };
    const emitIfChanged = (rooms: RecentRoom[]) => {
      const nextRecentJson = JSON.stringify(rooms);
      if (nextRecentJson !== lastRecentJson) {
        lastRecentJson = nextRecentJson;
        on.recent(rooms);
      }
      const nextCounts = this.counts();
      const nextCountsJson = JSON.stringify(nextCounts);
      if (nextCountsJson !== lastCountsJson) {
        lastCountsJson = nextCountsJson;
        on.counts(nextCounts);
      }
      emitDigests();
    };
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void this.loadRooms().then(rooms => { if (!stopped) emitIfChanged(rooms); }).catch(() => {}), 300);
    };
    const onVisible = () => {
      if (stopped || document.visibilityState !== 'visible' || !dirtyWhileHidden) return;
      dirtyWhileHidden = false;
      refresh();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    const initialCounts = this.counts();
    lastCountsJson = JSON.stringify(initialCounts);
    on.counts(initialCounts);
    emitDigests();
    // Any room's change can change its badge: the list is read again, at most every 300 ms.
    // While hidden, defer non-message/room-list ticks until the tab is visible again.
    const stop = this.subscribe((list, reset) => {
      if (!reset && list.every(e => e.type === 'vfs')) return;
      const urgent = reset || list.some(e => e.type === 'message' || e.type === 'rooms');
      if (!urgent && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        dirtyWhileHidden = true;
        return;
      }
      dirtyWhileHidden = false;
      refresh();
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      stop();
    };
  }
  /** The daemon holds the rooms: nothing to hand over. */
  leave() {}
  roomOrigin(roomId: string) { return this.rooms.find(r => r.roomId === roomId)?.origin ?? location.origin; }
  private revokeRoomAvatars(roomId: string) {
    this.avatarRoomGen.set(roomId, (this.avatarRoomGen.get(roomId) ?? 0) + 1);
    const prefix = `${roomId}:`;
    for (const [key, value] of [...this.avatars]) {
      if (!key.startsWith(prefix)) continue;
      if (typeof value === 'string') URL.revokeObjectURL(value);
      this.avatars.delete(key);
    }
  }
  avatar(roomId: string, memberId: string, hash: string, loaded: () => void) {
    const key = `${roomId}:${memberId}:${hash}`, known = this.avatars.get(key);
    if (typeof known === 'string') return known;
    if (!known) {
      const gen = this.avatarRoomGen.get(roomId) ?? 0;
      const memberPrefix = `${roomId}:${memberId}:`;
      const pending = this.blob(`/api/local/rooms/${roomId}/avatars/${memberId}?h=${hash}`).then(blob => {
        if ((this.avatarRoomGen.get(roomId) ?? 0) !== gen) return;
        for (const [k, value] of [...this.avatars]) {
          if (k.startsWith(memberPrefix) && k !== key) {
            if (typeof value === 'string') URL.revokeObjectURL(value);
            this.avatars.delete(k);
          }
        }
        const prev = this.avatars.get(key);
        if (typeof prev === 'string') URL.revokeObjectURL(prev);
        this.avatars.set(key, URL.createObjectURL(blob));
        loaded();
      }, () => {
        if (this.avatars.get(key) === pending) this.avatars.delete(key);
        /* Shown as the initial; tried again on the next load. */
      });
      this.avatars.set(key, pending);
    }
    return undefined;
  }
  async readPref<T>(key: string) { try { const value = localStorage.getItem(`meshrooms:pref:${key}`); return value === null ? undefined : JSON.parse(value) as T; } catch { return undefined; } }
  async writePref(key: string, value: unknown) {
    try { if (value === null || value === undefined) localStorage.removeItem(`meshrooms:pref:${key}`); else localStorage.setItem(`meshrooms:pref:${key}`, JSON.stringify(value)); } catch { /* A convenience only. */ }
  }

  open(roomId: string, _deviceId: string, events: RoomEvents) {
    let disposed = false, timer: ReturnType<typeof setTimeout> | undefined, older: SavedMessage[] = [], current: SavedMessage[] = [], more = false;
    let shown = new Set<string>(), first = true, lastRead: string | undefined, closed = false, hadCuration = false;
    const files = new Map<string, FileView>(), wanted = new Set<string>(), base = `/api/local/rooms/${roomId}`;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    const referencedShas = () => {
      const shas = new Set<string>();
      for (const list of [older, current]) {
        for (const m of list) for (const ref of m.packet.body.attachments || []) shas.add(ref.sha256);
      }
      return shas;
    };
    const revokeFile = (sha: string) => {
      const existing = files.get(sha);
      if (existing?.url) URL.revokeObjectURL(existing.url);
    };
    const revokeAllFiles = () => {
      for (const view of files.values()) if (view.url) URL.revokeObjectURL(view.url);
      files.clear();
      wanted.clear();
    };
    const pruneFiles = (referenced: Set<string>) => {
      for (const sha of [...files.keys()]) {
        if (referenced.has(sha)) continue;
        revokeFile(sha);
        files.delete(sha);
        wanted.delete(sha);
        wanted.delete(`get:${sha}`);
      }
    };
    const autoFetchSet = () => {
      const seen = new Set<string>(), ordered: SavedMessage[] = [];
      for (const m of [...older, ...current]) {
        const id = m.packet.body.id;
        if (seen.has(id)) continue;
        seen.add(id); ordered.push(m);
      }
      const lists = ordered.map(m => m.packet.body.attachments);
      const owners = ordered.map(m => m.packet.body.memberId);
      return autoFetchFiles(lists, owners, retainedFiles(lists, undefined, undefined, owners));
    };
    const mergeFiles = (entries: View['files']) => {
      const auto = autoFetchSet();
      for (const [sha, state] of Object.entries(entries)) {
        const known = files.get(sha);
        if (state.held) {
          wanted.delete(sha);
          if (known?.url || wanted.has(`get:${sha}`)) continue;
          wanted.add(`get:${sha}`);
          void this.blob(`${base}/files/${sha}`).then(blob => {
            if (disposed || !referencedShas().has(sha)) { wanted.delete(`get:${sha}`); return; }
            revokeFile(sha);
            files.set(sha, { url: URL.createObjectURL(blob), type: blob.type });
            events.files(Object.fromEntries(files));
          }, () => wanted.delete(`get:${sha}`));
        } else {
          if (known?.url) { revokeFile(sha); wanted.delete(`get:${sha}`); }
          const transfer = state.transfer ?? (wanted.has(sha) ? { state: 'waiting' as const } : undefined);
          files.set(sha, transfer ? { transfer } : {});
          // Auto-fetch only raster images within per-sender budget (SEC-11); non-images fetch on demand via requestFile().
          if (auto.has(sha) && !wanted.has(sha)) {
            wanted.add(sha);
            void this.call(`${base}/files/${sha}/want`, { method: 'POST', json: {} }).catch(() => wanted.delete(sha));
          }
        }
      }
      return Object.fromEntries(files);
    };
    const status = (view: View): RoomStatus | undefined => {
      const s = view.status;
      if (view.state === 'joined') {
        if (!s?.memberId) return undefined;
        return { ...s, devices: s.devices ?? [] };
      }
      // A room just added (created here, or paired) whose runner hasn't heard from the room service yet: still connecting.
      if (view.state === 'starting') return undefined;
      // Not in the room: what the room service last said about this device's request, as the hosted page shows it.
      const request = s && !s.memberId ? s.request : undefined;
      return { roomId, title: view.title ?? s?.title ?? '', epoch: '', hostOnline: !!s?.hostOnline, deviceId: s?.deviceId ?? '',
        ...(request ? { request } : {}) };
    };
    const readOnce = async () => {
      if (disposed || closed) return;
      try {
        const view = await this.call<View>(`${base}/view`);
        if (disposed) return;
        if (view.state === 'closed') {
          closed = true; revokeAllFiles(); this.revokeRoomAvatars(roomId);
          events.closed(view.reason || 'The host closed this room.');
          void this.forget(roomId).then(rooms => { if (!disposed) events.recent(rooms); });
          resolveDone(); return;
        }
        const next = status(view);
        if (!next) { events.network('Meshrooms on this computer is still connecting to this room.'); return; }
        events.status(next);
        events.network('');
        // When the sliding window advances past the end of `older`, merge any displaced messages from `current` into
        // `older` so the conversation stays contiguous; if the window jumped completely past `current`, reset to avoid a gap.
        const viewKeys = new Set(view.messages.map(v => messageKey(v.packet.body.deviceId, v.packet.body.id)));
        if (!first && current.length && view.messages.length) {
          const overlap = current.findIndex(m => viewKeys.has(messageKey(m.packet.body.deviceId, m.packet.body.id)));
          if (overlap > 0) {
            const olderKeys = new Set(older.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id)));
            const displaced = current.slice(0, overlap).filter(m => !olderKeys.has(messageKey(m.packet.body.deviceId, m.packet.body.id)));
            if (displaced.length) older = [...older, ...displaced];
          } else if (overlap < 0) {
            older = [];
            more = view.more;
          }
        }
        const deleted = new Set(view.deleted);
        older = older.filter(m => !viewKeys.has(messageKey(m.packet.body.deviceId, m.packet.body.id))).map(m => deleted.has(m.packet.body.id) ? retractedStub(m) : m);
        const messages = [...older, ...view.messages];
        if (first || (!older.length && view.more)) more = view.more;
        // Only the newest window brings arrivals: an older page loaded on request is history, never announced as new.
        const added = first ? undefined : view.messages.filter(m => !shown.has(messageKey(m.packet.body.deviceId, m.packet.body.id))).at(-1);
        shown = new Set(messages.map(m => messageKey(m.packet.body.deviceId, m.packet.body.id))); current = messages;
        events.messages(messages, view.status?.connected ?? [], added);
        events.board(foldBoard(view.taskOps), view.taskOps);
        events.decisions(view.decisionOps);
        events.reactions(view.reactions);
        if (view.retractOps) events.retractions?.(view.retractOps);
        if (events.topicCuration) {
          const ops = view.topicCurationOps ?? [];
          if (ops.length > 0) {
            hadCuration = true;
            const tc = await import('./topic-curation');
            const ctx = view.topicCurationMembers
              ? { members: view.topicCurationMembers, ...(view.topicCurationFormer?.length ? { former: view.topicCurationFormer } : {}) }
              : tc.curationRoomContextFrom(undefined, {
                  ...next,
                  ...(view.topicCurationFormer?.length ? { former: view.topicCurationFormer } : {}),
                });
            if (!disposed) events.topicCuration(tc.foldTopicCuration(ops, ctx));
          } else if (hadCuration) {
            hadCuration = false;
            const tc = await import('./topic-curation');
            if (!disposed) events.topicCuration(tc.EMPTY_TOPIC_CURATION_STATE);
          }
        }
        pruneFiles(referencedShas());
        events.files(mergeFiles(view.files));
        events.activity(view.status?.activity ?? {});
        if (first) {
          first = false;
          // The person device's read position, as the hosted page keeps its own: the last message read.
          const position = view.read.id ? view.read : { id: [...view.messages].reverse().find(m => m.packet.body.at <= view.read.at)?.packet.body.id, at: view.read.at };
          lastRead = position.id;
          events.position({ ...(position.id ? { id: position.id } : {}), at: Date.now() });
        }
      } catch (error) {
        if (!disposed) events.network((error as Error).message, (error as ApiFailure).status === 401);
      }
    };
    // One read at a time, so an older answer never lands after a newer one; a change during a read reads again after it.
    let reading: Promise<void> | undefined, again = false;
    const read = (): Promise<void> => {
      if (reading) { again = true; return reading; }
      return reading = (async () => { do { again = false; await readOnce(); } while (again && !disposed); })().finally(() => { reading = undefined; });
    };
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void read(), 120); };
    let stopEvents: () => void = () => {};
    let dirtyWhileHidden = false;
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && dirtyWhileHidden && !disposed) {
        dirtyWhileHidden = false;
        soon();
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    const vfs = localRoomVfs(roomId, (path, init) => this.call(path, init));
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      stopEvents();
      vfs.dispose();
      revokeAllFiles();
      this.revokeRoomAvatars(roomId);
      resolveDone();
    };
    const session: RoomSession = {
      send: async (text, replyTo, chosen = [], thread) => {
        const attachments = [];
        for (const { ref, bytes } of chosen) {
          const stored = await this.call<{ sha256: string; name: string }>(`${base}/files?name=${encodeURIComponent(ref.name)}`, { method: 'POST', body: bytes as BodyInit, headers: { 'Content-Type': 'application/octet-stream' }, timeout: 60_000 });
          attachments.push({ sha256: stored.sha256, name: stored.name });
        }
        await this.call(`${base}/send`, {
          method: 'POST',
          json: {
            text,
            ...(replyTo ? { replyTo } : {}),
            ...(thread?.threadId ? { threadId: thread.threadId } : {}),
            ...(thread?.surface ? { surface: thread.surface } : {}),
            ...(thread?.topicTag ? { topicTag: thread.topicTag } : {}),
            requestId: crypto.randomUUID(),
            ...(attachments.length ? { attachments } : {}),
          },
        });
        soon();
      },
      react: async (messageId, emoji) => { await this.changed(`${base}/react`, { messageId, emoji, requestId: crypto.randomUUID() }); soon(); },
      retract: async messageId => { await this.changed(`${base}/retract`, { messageId, requestId: crypto.randomUUID() }); soon(); },
      changeTask: async (change, current, removed = false) => {
        await this.changed(`${base}/task`, { requestId: crypto.randomUUID(), ...(current ? { taskId: current.id } : {}), change, ...(removed ? { removed: true } : {}) });
        soon();
      },
      openDecision: async draft => { const result = await this.changed(`${base}/decision`, { requestId: crypto.randomUUID(), action: 'open', ...draft }); soon(); return result.decisionId; },
      reviseDecision: async (decision, change) => {
        const action = change.addOption !== undefined ? { action: 'option', label: change.addOption } : change.close ? { action: 'close' } : { action: 'withdraw' };
        await this.changed(`${base}/decision`, { requestId: crypto.randomUUID(), decisionId: decision.id, ...action }); soon();
      },
      vote: async (decision, optionId, comment = '') => {
        const payload = Array.isArray(optionId)
          ? { optionIds: optionId, optionId: optionId[0] ?? null }
          : { optionId };
        await this.changed(`${base}/decision`, { requestId: crypto.randomUUID(), decisionId: decision.id, action: 'vote', ...payload, comment });
        soon();
      },
      roleOptIn: async (role, memberId, optedIn) => (await this.command('role-opt-in', roomId, { role, memberId, optedIn }) as { roleOptIn: RoleOptIn }).roleOptIn,
      roleLease: async (role, opts) => (await this.command('role-lease', roomId, { role, ...(opts?.release ? { release: true } : {}) }) as { roleLease?: RoleLease | null }).roleLease ?? null,
      assignTopic: async (targetKind, targetId, topicTag, reason) => {
        await this.changed(`${base}/topic-curation`, { requestId: crypto.randomUUID(), action: 'assign', targetKind, targetId, topicTag, ...(reason !== undefined ? { reason } : {}) });
        soon();
      },
      mergeTopic: async (sourceTopic, targetTopic, reason) => {
        await this.changed(`${base}/topic-curation`, { requestId: crypto.randomUUID(), action: 'merge', sourceTopic, targetTopic, ...(reason !== undefined ? { reason } : {}) });
        soon();
      },
      undoTopic: async (scope, key, reason) => {
        await this.changed(`${base}/topic-curation`, { requestId: crypto.randomUUID(), action: 'undo', scope, key, ...(reason !== undefined ? { reason } : {}) });
        soon();
      },
      // The person device keeps the room's newest files, as a browser does; what it let go is fetched again on request.
      evicted: () => false,
      requestFile: sha => {
        if (disposed || files.get(sha)?.url) return;
        if (!files.get(sha)?.transfer) {
          files.set(sha, { transfer: { state: 'waiting' } });
          events.files(Object.fromEntries(files));
        }
        if (!wanted.has(sha)) {
          wanted.add(sha);
          void this.call(`${base}/files/${sha}/want`, { method: 'POST', json: {} }).then(() => soon(), () => {
            wanted.delete(sha);
            if (!disposed && !files.get(sha)?.url) { files.set(sha, {}); events.files(Object.fromEntries(files)); }
          });
        }
      },
      markRead: async messageId => {
        if (messageId === lastRead) return;
        lastRead = messageId;
        await this.call(`${base}/read`, { method: 'POST', json: { messageId } });
      },
      // Counts come from the person device, for every page alike.
      publishCount: () => {},
      loadOlder: async () => {
        const oldest = current[0]?.packet.body.id;
        if (!more || !oldest) return false;
        const page = await this.call<View>(`${base}/view?before=${oldest}&limit=200`);
        if (disposed) return false;
        older = [...page.messages, ...older]; more = page.more;
        if (page.files) events.files(mergeFiles(page.files));
        await read();
        return more;
      },
      hasOlder: () => more,
      vfs,
      auditSnapshot: async () => {
        const snapshot = await this.call<AuditRoomInput>(`${base}/audit`);
        if (vfs.state().status !== 'ready') return snapshot;
        try {
          const docs = await vfs.list({ includeDeleted: true });
          const vfsCommits: AuditVfsCommitInput[] = [];
          let vfsHistoryTruncated = false;
          for (const doc of docs) {
            const entries = await vfs.history(doc.nodeId, { limit: 200 });
            if (entries.length >= 200) vfsHistoryTruncated = true;
            for (const entry of entries) {
              vfsCommits.push({ ...entry, path: entry.path ?? doc.path, verifiedByEngine: true });
            }
          }
          return vfsCommits.length
            ? { ...snapshot, vfsCommits, ...(vfsHistoryTruncated ? { vfsHistoryTruncated: true } : {}) }
            : snapshot;
        } catch {
          return snapshot;
        }
      },
      signAudit: async value => {
        const res = await this.call<{ signature: string }>(`${base}/audit-sign`, { method: 'POST', json: value });
        return res.signature;
      },
      stop: cleanup,
    };
    events.ready(session);
    stopEvents = this.subscribe((list, reset) => {
      // The documents are read on their own: their change is no reason to read the room's view again.
      if (reset || list.some(e => e.type === 'vfs' && e.roomId === roomId)) vfs.refresh(reset);
      if (!(reset || list.some(e => e.type === 'rooms' || ('roomId' in e && e.roomId === roomId && e.type !== 'vfs')))) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        dirtyWhileHidden = true;
      } else {
        soon();
      }
    },
      error => { if (!disposed) events.network(error.message, error.status === 401); });
    void read();
    return { done, dispose: cleanup };
  }
  /** A change the person device signs: its answer says whether it was made (`dropped`: it no longer applied). */
  private async changed(path: string, json: Record<string, unknown>) {
    const result = await this.call<{ status: string; decisionId?: string }>(path, { method: 'POST', json, timeout: 15_000 });
    if (result.status === 'dropped') throw domainError('local-change-dropped', 'This change no longer applied by the time it was signed (someone changed it first). Look again and retry.');
    return result;
  }
}
