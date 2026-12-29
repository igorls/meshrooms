/**
 * Where a room's digest (see attention.ts) is kept and how its readers hear of it.
 *
 * The digest itself, which quotes messages, lives beside the room's messages in IndexedDB and is written under the
 * room's fence, so only whoever holds the room writes it. localStorage carries a bare stamp per room and nothing of
 * the content: writing it is what tells this tab and the person's other tabs to read the digest again.
 */
import { decisionRulesOf } from './decision-rules';
import type { Task } from '../collab';
import { digestOf, isDigest, type AttentionDigest, type DigestInput } from './attention';
import type { DecisionBody, VoteBody } from './decisions';
import { foldDecisions } from './decisions';
import type { SavedMessage } from './peers';
import type { RoomStatus } from './protocol';
import type { ReactionChip } from './reactions';
import { isRetracted } from './retractions';
import { read, write, type Fence } from './storage';
import { resolveEffectiveTopic, type TopicCurationState } from './topic-curation';

/** Changes are gathered for this long before the digest is worked out again: a burst of messages is one pass. */
export const DIGEST_DELAY_MS = 1500;

const digestKey = (deviceId: string, roomId: string) => `attention:${deviceId}:${roomId}`;
const STAMP_PREFIX = 'meshrooms:attention:', LOCAL_EVENT = 'meshrooms-attention';
/** Room ids as room links carry them. */
const ROOM_ID = /^[a-f0-9-]{36}$/;
const stampKey = (deviceId: string, roomId: string) => `${STAMP_PREFIX}${deviceId}:${roomId}`;
function storage(): Storage | undefined { try { return globalThis.localStorage; } catch { return undefined; } }

function stamp(deviceId: string, roomId: string, present: boolean) {
  try {
    const store = storage(); if (!store) return;
    if (present) store.setItem(stampKey(deviceId, roomId), String(Date.now()));
    else store.removeItem(stampKey(deviceId, roomId));
    if (typeof dispatchEvent === 'function') dispatchEvent(new CustomEvent(LOCAL_EVENT, { detail: roomId }));
  } catch { /* Storage unavailable: readers keep what they have until the next change. */ }
}

/** Store a room's digest and tell its readers. */
export async function saveDigest(deviceId: string, roomId: string, digest: AttentionDigest, fence?: Fence) {
  await write(digestKey(deviceId, roomId), digest, fence);
  stamp(deviceId, roomId, true);
}
/** Nobody holds the room any more (it closed, was left, or fell past the background cap): its digest goes too. */
export async function clearDigest(deviceId: string, roomId: string) {
  const had = !!storage()?.getItem(stampKey(deviceId, roomId));
  // An empty record reads as no digest (isDigest refuses it), and holds none of the room's words.
  await write(digestKey(deviceId, roomId), null).catch(() => { /* Storage unavailable: the stamp still goes. */ });
  if (had) stamp(deviceId, roomId, false);
}
/** Clear the digest of every room but these: the ones somebody still holds. */
export function clearDigestsExcept(deviceId: string, held: ReadonlySet<string>) {
  for (const roomId of digestRooms(deviceId)) if (!held.has(roomId)) void clearDigest(deviceId, roomId);
}
export const loadDigest = (deviceId: string, roomId: string) => read<AttentionDigest>(digestKey(deviceId, roomId), isDigest);

/** The rooms that have a digest now. */
export function digestRooms(deviceId: string): string[] {
  const rooms: string[] = [];
  try {
    const store = storage(); if (!store) return rooms;
    const prefix = `${STAMP_PREFIX}${deviceId}:`;
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith(prefix) && ROOM_ID.test(key.slice(prefix.length))) rooms.push(key.slice(prefix.length));
    }
  } catch { /* Storage unavailable: nothing to list. */ }
  return rooms;
}

/** Follow digests as they are written or cleared, here or in another tab; `roomId` is absent when any may have changed. */
export function onDigestsChanged(deviceId: string, listener: (roomId?: string) => void) {
  const prefix = `${STAMP_PREFIX}${deviceId}:`;
  const fromOther = (event: StorageEvent) => {
    if (event.key === null) listener();
    else if (event.key.startsWith(prefix)) listener(event.key.slice(prefix.length));
  };
  const fromHere = (event: Event) => { const roomId = (event as CustomEvent<unknown>).detail; listener(typeof roomId === 'string' ? roomId : undefined); };
  addEventListener('storage', fromOther); addEventListener(LOCAL_EVENT, fromHere);
  return () => { removeEventListener('storage', fromOther); removeEventListener(LOCAL_EVENT, fromHere); };
}

/** Every stored digest of this device, by room. A digest that fails to load is left out. */
export async function loadDigests(deviceId: string): Promise<Record<string, AttentionDigest>> {
  const out: Record<string, AttentionDigest> = {};
  await Promise.all(digestRooms(deviceId).map(async roomId => {
    const digest = await loadDigest(deviceId, roomId).catch(() => undefined);
    if (digest) out[roomId] = digest;
  }));
  return out;
}

/**
 * Every digest of this device, by room, now and again whenever one changes. Reads are serialized and the newest
 * state wins, so a slow read can never put an older answer over a newer one.
 */
export function watchDigests(deviceId: string, on: (digests: Record<string, AttentionDigest>) => void) {
  let stopped = false, running = false, again = false, lastJson = '';
  const refresh = async () => {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const digests = await loadDigests(deviceId), json = JSON.stringify(digests);
        if (stopped) return;
        if (json !== lastJson) { lastJson = json; on(digests); }
      } while (again);
    } catch { /* Storage unavailable: the next change tries again. */ }
    finally { running = false; }
  };
  void refresh();
  const stop = onDigestsChanged(deviceId, () => void refresh());
  return () => { stopped = true; stop(); };
}

/** What a room's engine holds that its digest is made of. */
export type DigestSources = {
  messages: SavedMessage[];
  stored?: () => Promise<SavedMessage[]>;
  tasks: Task[];
  decisionOps: (DecisionBody | VoteBody)[];
  reactions: ReactionChip[];
  topicCuration?: TopicCurationState;
};

function hasTopicOverlay(curation: TopicCurationState | undefined): curation is TopicCurationState {
  return !!curation && (curation.assignments.size > 0 || curation.aliases.size > 0);
}

/** Stored messages as the digest reads them. */
export function digestMessages(messages: SavedMessage[], topicCuration?: TopicCurationState): DigestInput['messages'] {
  const overlay = hasTopicOverlay(topicCuration) ? topicCuration : undefined;
  return messages.map(m => {
    const b = m.packet.body;
    const topicTag = overlay ? resolveEffectiveTopic(overlay, 'message', b.id, b.topicTag).topicTag : b.topicTag;
    return { id: b.id, memberId: b.memberId, text: b.text, at: b.at, ...(b.replyTo ? { replyTo: b.replyTo } : {}), ...(b.threadId ? { threadId: b.threadId } : {}),
      ...(b.surface ? { surface: b.surface } : {}), ...(topicTag ? { topicTag } : {}), ...(isRetracted(m) ? { retracted: true } : {}) };
  });
}

/** The digest's input from a room's status and what its engine holds; undefined until this device is admitted. */
export function digestInput(status: Pick<RoomStatus, 'memberId' | 'ownerId' | 'members' | 'formerDevices'> & Partial<Pick<RoomStatus, 'settings'>> | undefined, sources: DigestSources): DigestInput | undefined {
  const memberId = status?.memberId;
  if (!memberId) return undefined;
  const members = status.members ?? [];
  const overlay = hasTopicOverlay(sources.topicCuration) ? sources.topicCuration : undefined;
  const foldedDecisions = foldDecisions(sources.decisionOps, { ownerId: status.ownerId, members: [...members], former: (status.formerDevices ?? []).map(f => ({ id: f.memberId, role: f.role })), rules: decisionRulesOf(status.settings) });
  const decisions = overlay
    ? foldedDecisions.map(d => {
      const eff = resolveEffectiveTopic(overlay, 'decision', d.key, d.topicTag).topicTag;
      if (eff === d.topicTag) return d;
      if (eff === undefined) { const { topicTag: _removed, ...rest } = d; return rest; }
      return { ...d, topicTag: eff };
    })
    : foldedDecisions;
  const tasks = overlay
    ? sources.tasks.map(t => {
      const eff = resolveEffectiveTopic(overlay, 'task', t.id, t.topicTag).topicTag;
      if (eff === t.topicTag) return t;
      if (eff === undefined) { const { topicTag: _removed, ...rest } = t; return rest; }
      return { ...t, topicTag: eff };
    })
    : sources.tasks;
  return {
    memberId,
    // Members from before agents existed are people (as unread.ts reads them).
    participants: members.map(m => ({ id: m.id, name: m.name, role: m.role ?? 'human' as const })),
    messages: digestMessages(sources.messages, overlay),
    reactions: sources.reactions,
    decisions,
    tasks,
    joinedAt: members.find(m => m.id === memberId)?.joinedAt,
  };
}

/** A room's publisher for whoever holds it: it reads the room from its engine, and starts by working the digest out once. */
export function publish(deviceId: string, roomId: string, engine: { attentionSources(): Promise<DigestSources> }, status: () => Parameters<typeof digestInput>[0], fence: Fence) {
  const publisher = new DigestPublisher(deviceId, roomId, async () => {
    const sources = await engine.attentionSources();
    if (!sources.stored) return digestInput(status(), sources);
    // A room held in the background: its stored history, then what it holds that is not stored yet.
    const stored = await sources.stored(), key = (m: SavedMessage) => `${m.packet.body.deviceId}:${m.packet.body.id}`;
    const held = new Set(stored.map(key));
    return digestInput(status(), { ...sources, messages: [...stored, ...sources.messages.filter(m => !held.has(key(m)))] });
  }, () => fence);
  publisher.touch();
  return publisher;
}

/**
 * Keeps one room's digest current for whoever holds the room. `touch()` says something changed; the digest is worked
 * out again a moment later, and stored only when it differs from the last one stored here.
 */
export class DigestPublisher {
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private again = false;
  private stopped = false;
  private last?: string;
  private members = '';
  constructor(
    private deviceId: string, private roomId: string,
    private input: () => Promise<DigestInput | undefined>, private fence: () => Fence | undefined,
    private delayMs = DIGEST_DELAY_MS, private now: () => number = () => Date.now(),
  ) {}
  touch() {
    if (this.stopped) return;
    if (this.running) { this.again = true; return; }
    this.timer ??= setTimeout(() => { this.timer = undefined; void this.run(); }, this.delayMs);
  }
  /** The room's status arrived: a rename, a role change or this device's admission changes who a message is for. */
  status(status: Pick<RoomStatus, 'memberId' | 'ownerId' | 'members'>) {
    const members = JSON.stringify([status.memberId, status.ownerId, (status.members ?? []).map(m => [m.id, m.name, m.role])]);
    if (members === this.members) return;
    this.members = members;
    this.touch();
  }
  /** Work it out now and wait for it: for tests, and for a holder about to let the room go. */
  async flush() { clearTimeout(this.timer); this.timer = undefined; if (!this.running) await this.run(); }
  stop() { this.stopped = true; clearTimeout(this.timer); this.timer = undefined; }
  private async run() {
    if (this.stopped) return;
    this.running = true;
    try {
      const input = await this.input();
      if (!input || this.stopped) return;
      const digest = digestOf(input, this.now()), json = JSON.stringify(digest);
      if (json === this.last) return;
      await saveDigest(this.deviceId, this.roomId, digest, this.fence());
      this.last = json;
    } catch { /* Fenced out or storage failed: whoever holds the room next writes it. */ }
    finally {
      this.running = false;
      if (this.again && !this.stopped) { this.again = false; this.touch(); }
    }
  }
}
