/**
 * "Needs you": what in the open room is waiting on this person, from what the room already holds (no protocol).
 * - Messages for them (an @mention of them, or a reply to one of theirs) from the last day that they haven't engaged
 *   with since: no reply from them to it, no reaction from them on it, and nothing they wrote in the room after it.
 * - Open decisions they haven't voted on: until it closes, or for three days when it has no deadline.
 * - Tasks they created or handed out that someone else finished in the last three days.
 * Opening a message or a task from the strip marks it seen on this device, and Clear marks all of it seen (decisions
 * included); voting clears a decision anywhere.
 */
import { mentionedIds, type Task } from '../collab';
import type { Participant } from '../room';
import type { Decision } from './decisions';

export const MESSAGE_WINDOW_MS = 24 * 60 * 60_000;
export const TASK_WINDOW_MS = 3 * 24 * 60 * 60_000;
/** How long an open decision with no deadline asks for a vote. One with a deadline asks until it closes. */
export const DECISION_WINDOW_MS = 3 * 24 * 60 * 60_000;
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
    ? decisions.filter(d => d.state === 'open' && !d.votes.some(v => v.memberId === memberId && v.optionId)
      && (d.closesAt !== null || now - d.createdAt <= DECISION_WINDOW_MS) && !seen.has(decisionMark(d)))
      .sort((a, b) => (a.closesAt ?? Infinity) - (b.closesAt ?? Infinity) || a.createdAt - b.createdAt)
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
/** Adds marks, keeping the newest MAX_SEEN, and returns the new set. */
export function markSeen(roomId: string, current: ReadonlySet<string>, marks: string[]): Set<string> {
  const next = [...current.values()].filter(m => !marks.includes(m)).concat(marks).slice(-MAX_SEEN);
  try { localStorage.setItem(seenKey(roomId), JSON.stringify(next)); } catch {}
  return new Set(next);
}
