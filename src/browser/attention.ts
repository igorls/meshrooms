/**
 * "Needs you": what in the open room is waiting on this person, from what the room already holds (no protocol).
 * - Messages for them (an @mention of them, or a reply to one of theirs) from the last day that they haven't engaged
 *   with since: no reply from them to it, no reaction from them on it, and nothing they wrote in the room after it.
 * - Open decisions they haven't voted on: until it closes, or for three days when it has no deadline.
 * - Tasks they created or handed out that someone else finished in the last three days.
 * Opening a message or a task from the strip marks it seen on this device, and Clear marks all of it seen (decisions
 * included); voting clears a decision anywhere.
 */
import { deadlineOf } from './decision-rules';
import { readableMessage } from '../message-display';
import { mentionedIds, type Task } from '../collab';
import type { Participant } from '../room';
import { voteOptionIds, type Decision } from './decisions';

export const MESSAGE_WINDOW_MS = 24 * 60 * 60_000;
export const TASK_WINDOW_MS = 3 * 24 * 60 * 60_000;
/** How long an open decision with no deadline asks for a vote. One with a deadline asks until it closes. */
export const DECISION_WINDOW_MS = 3 * 24 * 60 * 60_000;
/**
 * Whether an open decision still asks for votes: until a steward closes it when its asker set a deadline, until the
 * room's own deadline (decision-rules.ts) when the host set one, and in any case for the window above.
 */
export const stillAsks = (d: Pick<Decision, 'closesAt' | 'roomClosesAt' | 'createdAt'>, now: number): boolean =>
  d.closesAt !== null || (d.roomClosesAt !== undefined && now < d.roomClosesAt) || now - d.createdAt <= DECISION_WINDOW_MS;
/** How many seen marks a room keeps: enough for a busy day, small enough for localStorage. */
export const MAX_SEEN = 300;

export type AttentionMessage = { id: string; memberId: string; text: string; at: number; replyTo?: string; threadId?: string; surface?: string; retracted?: boolean };
type Viewer = { memberId: string; participants: Pick<Participant, 'id' | 'name' | 'role'>[] };
export type MessagesInput = Viewer & {
  /** In arrival order, as the room stores them; one copy per id (the canonical one). */
  messages: AttentionMessage[];
  reactions: { messageId: string; memberIds: string[] }[];
};
export type ForYou = { id: string; memberId: string; how: 'mention' | 'reply' | 'needs-human'; at: number; threadId?: string };
export type WindowInput = Viewer & { decisions: Decision[]; tasks: Task[]; seen: ReadonlySet<string>; now: number };
export type AttentionInput = MessagesInput & WindowInput;
export type Attention = {
  messages: Omit<ForYou, 'at'>[];
  decisions: Decision[];
  tasks: Task[];
};

/** A done task's finish: who moved it to done, when, and at which revision (the last change, for a task without it). */
export const finishOf = (task: Task) => task.finished ?? { by: task.updatedBy, at: task.updatedAt, revision: task.revision };
/**
 * When a task came back to the people who asked for it: handed in for review, or finished. A task in review that
 * predates the record (an older device's operation) counts from its last change, like `finishOf`.
 */
export const handedInOf = (task: Task) =>
  task.status === 'review' ? task.submitted ?? { by: task.updatedBy, at: task.updatedAt, revision: task.revision } : finishOf(task);
/** Whether a task waits on whoever created or assigned it: work handed in for review, or finished. */
export const handedIn = (task: Task) => task.status === 'review' || task.status === 'done';
/**
 * The mark a task leaves when seen: handing it in or finishing it again later asks again (so seeing it in review
 * doesn't hide its finish); editing its notes or link doesn't.
 */
export const taskMark = (task: Task) => `task:${task.id}@${handedInOf(task).revision}`;
export const messageMark = (id: string) => `message:${id}`;
export const decisionMark = (decision: Pick<Decision, 'key'>) => `decision:${decision.key}`;

/**
 * Messages for this person that they haven't engaged with, at any age. It reads the whole conversation, so it doesn't
 * take the clock: callers keep it while only time passes and apply the windows with `attentionAt`.
 */
export function messagesForYou({ memberId, participants, messages, reactions }: MessagesInput): ForYou[] {
  const authorOf = new Map(messages.map(m => [m.id, m.memberId]));
  const roleOf = new Map(participants.map(p => [p.id, p.role]));
  const viewerIsHuman = roleOf.get(memberId) === 'human';
  const repliedTo = new Set<string>();
  const lastHumanIndexByThread = new Map<string, number>();
  const humanRepliedTo = new Set<string>();
  let lastOwn = -1;
  messages.forEach((m, i) => {
    if (m.memberId === memberId) {
      lastOwn = i;
      if (m.replyTo) repliedTo.add(m.replyTo);
    }
    if (!m.retracted && roleOf.get(m.memberId) === 'human') {
      if (m.threadId) lastHumanIndexByThread.set(m.threadId, i);
      if (m.replyTo) humanRepliedTo.add(m.replyTo);
    }
  });
  const reacted = new Set(reactions.filter(r => r.memberIds.includes(memberId)).map(r => r.messageId));
  const forYou: ForYou[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.memberId === memberId || m.retracted || reacted.has(m.id)) continue;
    const thread = m.threadId ? { threadId: m.threadId } : {};
    if (viewerIsHuman && m.surface === 'needs-human' && m.threadId) {
      const resolvedByHuman = (lastHumanIndexByThread.get(m.threadId) ?? -1) > i || humanRepliedTo.has(m.id);
      if (!resolvedByHuman) {
        forYou.push({ id: m.id, memberId: m.memberId, how: 'needs-human', at: m.at, threadId: m.threadId });
        continue;
      }
    }
    if (i <= lastOwn || repliedTo.has(m.id)) continue;
    if (mentionedIds(m.text, participants, { broadcast: false }).includes(memberId)) {
      forYou.push({ id: m.id, memberId: m.memberId, how: 'mention', at: m.at, ...thread });
    } else if (m.replyTo && authorOf.get(m.replyTo) === memberId) {
      forYou.push({ id: m.id, memberId: m.memberId, how: 'reply', at: m.at, ...thread });
    }
  }
  return forYou;
}

/** What needs this person now: the messages for them, the decisions and the tasks, within their windows and not seen. */
export function attentionAt(forYou: ForYou[], { memberId, participants, decisions, tasks, seen, now }: WindowInput): Attention {
  const messages = forYou.filter(m => now - m.at <= MESSAGE_WINDOW_MS && !seen.has(messageMark(m.id))).map(({ at: _, ...m }) => m);

  const viewer = participants.find(p => p.id === memberId);
  // Only people's votes count, so only a person is asked for one.
  const asked = viewer?.role === 'human'
    ? decisions.filter(d => d.state === 'open' && !d.votes.some(v => v.memberId === memberId && voteOptionIds(v).length > 0)
      && stillAsks(d, now) && !seen.has(decisionMark(d)))
      .sort((a, b) => (deadlineOf(a) ?? Infinity) - (deadlineOf(b) ?? Infinity) || a.createdAt - b.createdAt)
    : [];

  const review = tasks.filter(t => {
    if (!handedIn(t) || !(t.createdBy === memberId || t.assignedBy === memberId)) return false;
    const back = handedInOf(t);
    return back.by !== memberId && now - Date.parse(back.at) <= TASK_WINDOW_MS && !seen.has(taskMark(t));
  }).sort((a, b) => Date.parse(handedInOf(a).at) - Date.parse(handedInOf(b).at));

  return { messages, decisions: asked, tasks: review };
}

export function attentionOf(input: AttentionInput): Attention {
  return attentionAt(messagesForYou(input), input);
}

export const attentionCount = (a: Attention) => a.messages.length + a.decisions.length + a.tasks.length;

const seenKey = (roomId: string) => `meshrooms:attention-seen:${roomId}`;
export function loadSeen(roomId: string): Set<string> {
  try {
    const list = JSON.parse(localStorage.getItem(seenKey(roomId)) || '[]');
    return new Set(Array.isArray(list) ? list.filter((s): s is string => typeof s === 'string') : []);
  } catch { return new Set(); }
}
/** Follow seen marks set in the person's other tabs. */
export function onSeenChanged(listener: () => void) {
  const heard = (event: StorageEvent) => { if (event.key === null || event.key.startsWith('meshrooms:attention-seen:')) listener(); };
  addEventListener('storage', heard);
  return () => removeEventListener('storage', heard);
}
/** Adds marks, keeping the newest MAX_SEEN, and returns the new set. */
export function markSeen(roomId: string, current: ReadonlySet<string>, marks: string[]): Set<string> {
  const next = [...current.values()].filter(m => !marks.includes(m)).concat(marks).slice(-MAX_SEEN);
  try { localStorage.setItem(seenKey(roomId), JSON.stringify(next)); } catch {}
  return new Set(next);
}

/**
 * A room's digest: what may need this person there, worked out by whoever holds the room (the tab showing it, the
 * leader keeping it in the background, or the person device on this computer) for a reader that does not hold it.
 * It carries every candidate inside its window when it was made; the reader applies the windows again at its own
 * time and drops what this device has marked seen (`digestNow`), so a digest stays right while only time passes.
 */
export type DigestMessage = { kind: 'message'; id: string; memberId: string; name: string; how: ForYou['how']; at: number; threadId?: string; topicTag?: string; excerpt?: string };
export type DigestDecision = { name?: string; context?: string; choices?: { label: string; n: number }[]; kind: 'decision'; key: string; question: string; at: number; closesAt: number | null; /** `closesAt` is the room's deadline, not one the asker set. */ byRoom?: true; topicTag?: string };
/** `mark` is the task's seen mark (it names the finish), `name` who finished it. */
export type DigestTask = { notes?: string; kind: 'task'; id: string; title: string; mark: string; memberId: string; name: string; at: number; topicTag?: string };
/** `earlier`: from before this person joined, handed to them later (roster-newcomers.ts): listed, and never notified. */
export type DigestItem = (DigestMessage | DigestDecision | DigestTask) & { earlier?: true };
export type AttentionDigest = { memberId: string; items: DigestItem[] };
export type DigestInput = Viewer & {
  messages: (AttentionMessage & { topicTag?: string })[];
  reactions: { messageId: string; memberIds: string[] }[];
  decisions: Decision[];
  tasks: Task[];
  /** When this person joined the room, on the room service's clock (BrowserMember.joinedAt). */
  joinedAt?: number;
};

/** How far an author's clock may run behind and its message still count as sent after someone joined. */
const EARLIER_SLACK_MS = 5 * 60_000;
/** Whether something of `at` is from before a person who joined at `joinedAt`, whom nothing of it is news to. */
export const beforeJoining = (at: number, joinedAt: number | undefined) => joinedAt !== undefined && at < joinedAt - EARLIER_SLACK_MS;

/** A digest names at most this many messages (the newest), decisions and tasks each: a list, not a second history. */
export const DIGEST_MAX_EACH = 30;
const EXCERPT_MAX = 160, FORMER = '';

/** A message's opening on one line: enough to recognise it in a list. */
export function excerptOf(text: string): string {
  const line = readableMessage(text).replace(/\s+/g, ' ').trim();
  return line.length > EXCERPT_MAX ? `${line.slice(0, EXCERPT_MAX - 1).trimEnd()}…` : line;
}

export function digestOf(input: DigestInput, now: number): AttentionDigest {
  const names = new Map(input.participants.map(p => [p.id, p.name]));
  const nameOf = (id: string) => names.get(id) ?? FORMER;
  const byId = new Map<string, DigestInput['messages'][number]>();
  for (const m of input.messages) if (!byId.has(m.id)) byId.set(m.id, m);
  const a = attentionAt(messagesForYou(input), { ...input, seen: new Set(), now });
  const messages: DigestMessage[] = a.messages.slice(-DIGEST_MAX_EACH).map(m => {
    const full = byId.get(m.id), excerpt = full ? excerptOf(full.text) : '';
    return { kind: 'message', id: m.id, memberId: m.memberId, name: nameOf(m.memberId), how: m.how, at: full?.at ?? now,
      ...(m.threadId ? { threadId: m.threadId } : {}), ...(full?.topicTag ? { topicTag: full.topicTag } : {}), ...(excerpt ? { excerpt } : {}) };
  });
  const decisions: DigestDecision[] = a.decisions.slice(0, DIGEST_MAX_EACH).map(d => ({
    kind: 'decision', key: d.key, question: d.question,
    name: nameOf(d.createdBy), context: d.context.slice(0, 2048),
    choices: d.options.map(o => ({ label: o.label, n: d.tally.tally[o.id] ?? 0 })), at: d.createdAt, closesAt: deadlineOf(d), ...(d.roomClosesAt !== undefined ? { byRoom: true as const } : {}), ...(d.topicTag ? { topicTag: d.topicTag } : {}),
  }));
  const tasks: DigestTask[] = a.tasks.slice(-DIGEST_MAX_EACH).map(t => {
    const finish = finishOf(t);
    return { kind: 'task', id: t.id, title: t.title, notes: t.notes.slice(0, 2048), mark: taskMark(t), memberId: finish.by, name: nameOf(finish.by), at: Date.parse(finish.at),
      ...(t.topicTag ? { topicTag: t.topicTag } : {}) };
  });
  const items: DigestItem[] = [...messages, ...decisions, ...tasks];
  return { memberId: input.memberId, items: items.map(i => beforeJoining(i.at, input.joinedAt) ? { ...i, earlier: true as const } : i) };
}

/** The seen mark of a digest item, as `markSeen` takes it. */
export const digestMark = (item: DigestItem) => item.kind === 'message' ? messageMark(item.id) : item.kind === 'decision' ? `decision:${item.key}` : item.mark;

/** What of a digest needs the person now: inside its window at `now`, and not marked seen on this device. */
export function digestNow(digest: AttentionDigest | undefined, seen: ReadonlySet<string>, now: number): DigestItem[] {
  if (!digest) return [];
  return digest.items.filter(item => {
    if (seen.has(digestMark(item))) return false;
    if (item.kind === 'message') return now - item.at <= MESSAGE_WINDOW_MS;
    // A decision with a deadline asks until a steward closes it (an operation, which makes a new digest); one
    // without asks for its window. The same rule the room applies to its own list.
    if (item.kind === 'decision') return (item.closesAt !== null && (!item.byRoom || now < item.closesAt)) || now - item.at <= DECISION_WINDOW_MS;
    return now - item.at <= TASK_WINDOW_MS;
  });
}

const str = (v: unknown, max = 4096): v is string => typeof v === 'string' && v.length <= max;
const optStr = (v: unknown) => v === undefined || str(v, 200);
const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** A stored digest is read back as untrusted as anything else in storage. */
export function isDigest(value: unknown): value is AttentionDigest {
  const d = value as AttentionDigest | null;
  if (!d || typeof d !== 'object' || !str(d.memberId, 100) || !Array.isArray(d.items) || d.items.length > DIGEST_MAX_EACH * 3) return false;
  return d.items.every((i: DigestItem | null) => {
    if (!i || typeof i !== 'object' || !time(i.at) || !optStr(i.topicTag) || (i.earlier !== undefined && i.earlier !== true)) return false;
    if (i.kind === 'message') return str(i.id, 100) && str(i.memberId, 100) && str(i.name, 200) && (i.how === 'mention' || i.how === 'reply' || i.how === 'needs-human') && optStr(i.threadId) && optStr(i.excerpt);
    if (i.kind === 'decision') return optStr(i.name) && (i.context === undefined || str(i.context, 2048))
      && (i.choices === undefined || (Array.isArray(i.choices) && i.choices.length <= 100 && i.choices.every(c => c && str(c.label) && Number.isSafeInteger(c.n) && c.n >= 0)))
      && str(i.key, 200) && str(i.question) && (i.closesAt === null || time(i.closesAt));
    return i.kind === 'task' && (i.notes === undefined || str(i.notes, 2048)) && str(i.id, 100) && str(i.title) && str(i.mark, 200) && str(i.memberId, 100) && str(i.name, 200);
  });
}
