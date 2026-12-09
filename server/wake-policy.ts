/**
 * A binding's wake policy: which kinds of room work wake the agent's harness (`bind`/`watch --wake-on`).
 *
 * It narrows what the watcher wakes for, never what `listen` returns. The policy lives in the binding (watch.json), which
 * `bindingDigest` covers, so only the operator's `watch`/`bind` sets or changes it: a file changed any other way leaves
 * wakes off. Work the policy leaves out is not consumed: no cursor moves, so it stays in the room for the agent's next
 * `listen` (a wake for something else, or a live session), and the watcher's check of it costs no model tokens.
 *
 * A binding without a policy wakes for everything it always did (WAKE_ALL), and keeps its digest.
 */
import { wakeReasons } from '../src/collab';
import type { Message } from '../src/room';

export type WakePolicy = {
  /** A message naming the agent (`@Name`). */
  mentions: boolean;
  /** A reply to one of the agent's messages. */
  replies: boolean;
  /** A task assigned to the agent. */
  assignments: boolean;
  /** A message for every agent: `@agents`, and on an open floor a person's message that names nobody. */
  agentsBroadcast: boolean;
  /** Decisions asking agents for advice: every one that reaches the agent, only those naming it (`--ask-agents`), or none. */
  decisions: 'all' | 'asked-me' | 'none';
  /** The agent's own decisions resolving or being withdrawn. */
  decisionOutcomes: boolean;
};

/** Today's behaviour, and what a binding without a policy does. */
export const WAKE_ALL: Readonly<WakePolicy> = Object.freeze({ mentions: true, replies: true, assignments: true, agentsBroadcast: true, decisions: 'all', decisionOutcomes: true });

/** The words `--wake-on` takes, in the order they are shown. */
export const WAKE_ON_WORDS = ['mentions', 'replies', 'assignments', 'agents', 'decisions', 'decisions-asked-me', 'outcomes'] as const;
const USAGE = `Use --wake-on with one or more of ${WAKE_ON_WORDS.join(', ')}, separated by commas, or all. `
  + 'For example: --wake-on mentions,replies,assignments,agents,decisions-asked-me';

/** Parses `--wake-on`. `all` (or every kind) is no policy at all: undefined, so the binding stays as it always was. */
export function parseWakeOn(value: string): WakePolicy | undefined {
  const words = value.split(',').map(word => word.trim().toLowerCase()).filter(Boolean);
  if (!words.length) throw new Error(USAGE);
  if (words.includes('all')) { if (words.length > 1) throw new Error(USAGE); return undefined; }
  const unknown = words.filter(word => !(WAKE_ON_WORDS as readonly string[]).includes(word));
  if (unknown.length) throw new Error(`--wake-on doesn't know ${unknown.join(', ')}. ${USAGE}`);
  const has = (word: (typeof WAKE_ON_WORDS)[number]) => words.includes(word);
  const policy: WakePolicy = { mentions: has('mentions'), replies: has('replies'), assignments: has('assignments'), agentsBroadcast: has('agents'),
    decisions: has('decisions') ? 'all' : has('decisions-asked-me') ? 'asked-me' : 'none', decisionOutcomes: has('outcomes') };
  return sameWakePolicy(policy, WAKE_ALL) ? undefined : policy;
}

const sameWakePolicy = (a: WakePolicy, b: WakePolicy) => (Object.keys(WAKE_ALL) as (keyof WakePolicy)[]).every(key => a[key] === b[key]);

/** The policy a binding's stored value means: none, or anything unreadable, wakes as always (WAKE_ALL). */
export function wakePolicyOf(stored: unknown): WakePolicy {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { ...WAKE_ALL };
  const raw = stored as Record<string, unknown>, flag = (key: keyof WakePolicy) => typeof raw[key] === 'boolean' ? raw[key] as boolean : WAKE_ALL[key] as boolean;
  const decisions = raw.decisions === 'all' || raw.decisions === 'asked-me' || raw.decisions === 'none' ? raw.decisions : WAKE_ALL.decisions;
  return { mentions: flag('mentions'), replies: flag('replies'), assignments: flag('assignments'), agentsBroadcast: flag('agentsBroadcast'), decisions, decisionOutcomes: flag('decisionOutcomes') };
}

/** The policy as `--wake-on` would spell it: what watch-status and bindings show, and what binding again takes. */
export function describeWakeOn(stored: unknown): string {
  const p = wakePolicyOf(stored);
  if (sameWakePolicy(p, WAKE_ALL)) return 'all';
  const words = [p.mentions && 'mentions', p.replies && 'replies', p.assignments && 'assignments', p.agentsBroadcast && 'agents',
    p.decisions === 'all' ? 'decisions' : p.decisions === 'asked-me' ? 'decisions-asked-me' : '', p.decisionOutcomes && 'outcomes'].filter(Boolean);
  return words.length ? words.join(',') : 'nothing';
}

type View = Parameters<typeof wakeReasons>[0];
const KIND = { reply: 'replies', mention: 'mentions', broadcast: 'agentsBroadcast' } as const;
/**
 * Why a message that addresses the agent does, by the room's own rules (`wakeReasons`, which applies `wakes`' sender and
 * floor rules and the loop guard): it names the agent, replies to it, or went to every agent. One message can be several
 * of these; it wakes when any of them is on.
 */
export const messageWakeKinds = (view: View, message: Message, agentId: string) => wakeReasons(view, message, agentId).map(reason => KIND[reason]);

/** What a peek found, split by the policy into what wakes the agent and what it leaves for the agent's next listen. */
export function applyWakePolicy(policy: WakePolicy, view: View, agentId: string,
  found: { addressed: string[]; messages?: readonly Message[]; tasks: string[]; asked: { id: string; askAgents: boolean | string[] }[]; outcomes: string[] }) {
  const addressed: string[] = [], skipped = { addressed: [] as string[], tasks: [] as string[], decisions: [] as string[] };
  const window = found.messages ?? view.messages;
  for (const id of found.addressed) {
    const copies = window.filter(m => m.id === id);
    const kinds = [...new Set(copies.flatMap(m => messageWakeKinds(view, m, agentId)))];
    // One that can't be told apart wakes, as it always did.
    if (!kinds.length || kinds.some(kind => policy[kind])) addressed.push(id); else skipped.addressed.push(id);
  }
  const tasks = policy.assignments ? found.tasks : [];
  if (!policy.assignments) skipped.tasks.push(...found.tasks);
  const decisions: string[] = [];
  for (const d of found.asked) {
    const keep = policy.decisions === 'all' || (policy.decisions === 'asked-me' && Array.isArray(d.askAgents) && d.askAgents.includes(agentId));
    (keep ? decisions : skipped.decisions).push(d.id);
  }
  (policy.decisionOutcomes ? decisions : skipped.decisions).push(...found.outcomes);
  return { addressed, tasks, decisions, skipped };
}
