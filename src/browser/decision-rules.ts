/**
 * The host's rules for when a room's decisions close (docs/flows/decisions.md, "Closing"): how many people's votes decide
 * one, and how long one stays open when whoever asked set no deadline. Both apply to decisions already open.
 *
 * They only say when the asker's or the host's device closes a decision, which either may do at any time: the close
 * still pins the votes it counted and every device checks it as before, so devices that don't know the rules accept it.
 * That is why the room service's copy of the settings is enough here, as it is for the room's floor.
 */
import type { Outcome, Vote } from './decisions';

export type DecisionRules = {
  /** People's votes that decide, once one option leads. Absent: when a majority makes the result certain. */
  minVotes?: number;
  /** Hours a decision without its own deadline stays open. Absent: no deadline. */
  closeAfterHours?: number;
  /** When the host turned the deadline on, or changed it: decisions already open get the whole time from then. */
  since?: number;
};

export const MAX_MIN_VOTES = 10;
export const CLOSE_AFTER_HOURS: readonly number[] = [1, 24, 72, 168];
/** How long a decision settled by a single vote waits before it closes, so a mis-click can be taken back. */
export const SINGLE_VOTE_GRACE_MS = 3 * 60_000;

const isMinVotes = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_MIN_VOTES;
const isCloseAfter = (v: unknown): v is number => typeof v === 'number' && CLOSE_AFTER_HOURS.includes(v);
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** The rules in a room's settings, keeping only values a host can choose; undefined when the room has none. */
export function decisionRulesOf(settings: { decisionRules?: unknown } | undefined): DecisionRules | undefined {
  const r = settings?.decisionRules as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== 'object') return undefined;
  const rules: DecisionRules = {
    ...(isMinVotes(r.minVotes) ? { minVotes: r.minVotes } : {}),
    ...(isCloseAfter(r.closeAfterHours) ? { closeAfterHours: r.closeAfterHours, ...(isTime(r.since) ? { since: r.since } : {}) } : {}),
  };
  return Object.keys(rules).length ? rules : undefined;
}

/** Whether the host may ask for `value`: each rule absent, or one of the choices. */
export function validDecisionRules(value: unknown): value is Pick<DecisionRules, 'minVotes' | 'closeAfterHours'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (r.minVotes === undefined || isMinVotes(r.minVotes)) && (r.closeAfterHours === undefined || isCloseAfter(r.closeAfterHours));
}

/** The rules after the host asked for `asked`: the deadline keeps its start while it stays the same, and starts at `now` when it changes. */
export function nextDecisionRules(current: DecisionRules | undefined, asked: Pick<DecisionRules, 'minVotes' | 'closeAfterHours'>, now: number): DecisionRules | undefined {
  const same = asked.closeAfterHours === current?.closeAfterHours;
  return decisionRulesOf({ decisionRules: { ...asked, since: same ? current?.since : now } });
}

/** What the rules make of an open decision. Kept apart from its signed `closesAt`, which every revision repeats. */
export type RuledClose = {
  settled: boolean;
  /** People's votes this decision needs, where the host set a number (never more than the people who can vote). */
  votesNeeded?: number;
  /** Enough people voted and one option leads: it closes from this time on. */
  settlesAt?: number;
  /** The room's deadline, for a decision whose asker set none. */
  roomClosesAt?: number;
};

export function ruledClose(
  rules: DecisionRules | undefined, live: { tally: Outcome; settled: boolean }, votes: readonly Vote[],
  decision: { closesAt: number | null; createdAt: number },
): RuledClose {
  const roomClosesAt = decision.closesAt === null && rules?.closeAfterHours
    ? Math.max(decision.createdAt, rules.since ?? 0) + rules.closeAfterHours * 3_600_000 : undefined;
  const deadline = roomClosesAt !== undefined ? { roomClosesAt } : {};
  if (!rules?.minVotes) return { settled: live.settled, ...deadline };
  const { voters, people, result } = live.tally;
  const votesNeeded = Math.max(1, Math.min(rules.minVotes, people));
  // A number the host chose is a minimum: a result that is already certain still waits for it.
  const enough = voters >= votesNeeded, settled = live.settled && enough;
  if (settled || !enough || result !== 'decided') return { settled, votesNeeded, ...deadline };
  const last = Math.max(...votes.filter(v => v.counts && (v.optionIds?.length || v.optionId !== null)).map(v => v.at));
  return { settled, votesNeeded, settlesAt: voters === 1 ? last + SINGLE_VOTE_GRACE_MS : last, ...deadline };
}

type Closing = { state: string; closesAt: number | null; roomClosesAt?: number; settlesAt?: number; votesNeeded?: number; tally: Outcome };

/** When a decision's time runs out: its own deadline, or else the room's. */
export const deadlineOf = (d: Pick<Closing, 'closesAt' | 'roomClosesAt'>): number | null => d.closesAt ?? d.roomClosesAt ?? null;
/** When an open decision closes as things stand: its deadline, or sooner when enough people already voted. */
export function closingAt(d: Pick<Closing, 'closesAt' | 'roomClosesAt' | 'settlesAt'>): number | null {
  const deadline = deadlineOf(d);
  return d.settlesAt === undefined ? deadline : Math.min(d.settlesAt, deadline ?? Infinity);
}
/** Enough people voted, but no option leads: it waits for another vote or its deadline. */
export const isTied = (d: Pick<Closing, 'state' | 'votesNeeded' | 'tally'>): boolean =>
  d.state === 'open' && d.votesNeeded !== undefined && d.tally.voters >= d.votesNeeded && d.tally.result === 'draw';
