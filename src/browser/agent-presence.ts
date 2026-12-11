/** Framework-free agent presence, tooltip, strip summary, and roster-state formatters. */
import type { Task } from '../collab';
import { deriveActivity, duration, type ActivityRecord, type AgentActivity } from './activity';
import type { SavedMessage } from './peers';
import type { BrowserDevice, BrowserMember } from './protocol';

/**
 * Each agent's activity as this device sees it: the freshest report from the agent's devices it has an open channel
 * to, `relay` when a device is online at the room service (`online` or `session`) without an open channel from this
 * device, and `offline` when none of its devices are online at the room service. A record filed under the agent's own
 * id stands in where the agent has no device listed, or its id is itself connected.
 */
export function agentActivities(
  agents: readonly Pick<BrowserMember, 'id'>[],
  devices: readonly (Pick<BrowserDevice, 'id' | 'memberId'> & { session?: string; online?: boolean })[],
  connected: readonly string[],
  activity: Readonly<Record<string, ActivityRecord>>,
  now = Date.now(),
): Map<string, AgentActivity> {
  const open = new Set(connected), out = new Map<string, AgentActivity>();
  for (const agent of agents) {
    const own = devices.filter(d => d.memberId === agent.id), live = own.filter(d => open.has(d.id));
    const direct = Object.hasOwn(activity, agent.id) ? activity[agent.id] : undefined;
    const onlineAtService = own.some(d => Boolean(d.online || d.session));
    out.set(agent.id, live.length ? deriveActivity(live.map(d => activity[d.id]), true, now)
      : direct && (!own.length || open.has(agent.id)) ? deriveActivity([direct], true, now)
        : deriveActivity([], false, now, onlineAtService));
  }
  return out;
}

/**
 * Why an agent would not answer if someone addressed it now: `offline`, none of its devices are online at the room
 * service; `relay-only`, connected to the room service with no direct channel to this device; `not-listening`,
 * connected but its session stopped waiting for the room; `no-check-in`, it was working when it last touched the
 * bridge, too long ago to still count as working. `quiet` is the time since that last check-in.
 */
export type AgentTrouble =
  | { kind: 'offline' }
  | { kind: 'relay-only' }
  | { kind: 'not-listening' | 'no-check-in'; quiet: number };

/** An agent's trouble, or undefined while it would answer or nothing says it wouldn't (a bridge that reports no activity). */
export function agentTrouble(a: AgentActivity): AgentTrouble | undefined {
  if (a.state === 'offline') return { kind: 'offline' };
  if (a.state === 'relay') return { kind: 'relay-only' };
  if (a.state === 'online' || a.quiet === undefined) return undefined;
  return { kind: a.state === 'idle' ? 'not-listening' : 'no-check-in', quiet: a.quiet };
}

/** An agent's state as plain text, for tooltips: "Idle · 9 min", "Working · just now", "Reachable via relay", "Not listening". */
export function stateText(a: AgentActivity, now: number): string {
  if (a.state === 'offline') return 'Offline';
  if (a.state === 'relay') return 'Reachable via relay';
  if (a.state === 'online') return 'Online';
  if (a.quiet !== undefined) return a.state === 'idle' ? 'Not listening' : 'Busy, no check-in';
  return `${a.state === 'idle' ? 'Idle' : 'Working'} · ${duration(now - a.since)}`;
}

/** "Ash · Claude Code · claude-opus-5-5 · operated by you · Wakes when addressed". */
export function agentTitle(
  agent: Pick<BrowserMember, 'name'>,
  options: { state?: string; runtime?: string; operator?: string; wake?: string },
): string {
  const { state, runtime, operator, wake } = options;
  return `${agent.name}${state ? ` · ${state}` : ''} · ${runtime || 'agent'} · operated by ${operator}${wake ? ` · ${wake}` : ''}`;
}

/** The people whose messages an agent at work is answering. */
export function answeringOf(a: AgentActivity, canonicalById: ReadonlyMap<string, SavedMessage>): string[] {
  if (a.state !== 'working' || a.quiet !== undefined) return [];
  return [...new Set((a.on.messages || []).map(id => canonicalById.get(id)?.packet.body.memberId).filter((m): m is string => !!m))];
}

/** What an agent is doing, as text: "Replying to you · 1 min", "Working on “Fix header” · 4 min", "Idle · 3 h". */
export function activityText(
  a: AgentActivity,
  options: {
    now: number;
    tasks: readonly Task[];
    viewerId?: string;
    nameOf: (memberId: string) => string;
    canonicalById: ReadonlyMap<string, SavedMessage>;
  },
): string {
  if (a.state === 'offline') return 'Offline';
  if (a.state === 'relay') return 'Reachable via relay';
  if (a.state === 'online') return 'Online';
  if (a.quiet !== undefined) return `${a.state === 'idle' ? 'Not listening' : 'Busy'} · no check-in for ${duration(a.quiet)}`;
  const age = ` · ${duration(options.now - a.since)}`;
  if (a.state === 'idle') return `Idle${age}`;
  const task = a.on.tasks?.map(id => options.tasks.find(t => t.id === id)).find(Boolean);
  if (task) return `Working on “${task.title}”${age}`;
  const authors = [...new Set(answeringOf(a, options.canonicalById).map(id => id === options.viewerId ? 'you' : options.nameOf(id)))];
  return authors.length ? `Replying to ${authors.length > 1 ? `${authors.slice(0, -1).join(', ')} and ${authors.at(-1)}` : authors[0]}${age}` : `Working${age}`;
}

/** Summary label and visible text for the collapsed agent stack in the agent strip. */
export function stripSummary(
  stripStack: readonly Pick<BrowserMember, 'id'>[],
  activities: ReadonlyMap<string, AgentActivity>,
  stripCardsCount: number,
  compactChrome: boolean,
): { label: string; text: string } {
  // The same words as each face's tooltip: a quiet idle agent is "not listening", a quiet busy one "busy, no check-in".
  const count = { working: 0, idle: 0, online: 0, relay: 0, quiet: 0, stale: 0, offline: 0 };
  for (const agent of stripStack) {
    const a = activities.get(agent.id)!;
    count[a.state === 'offline' || a.state === 'online' || a.state === 'relay' ? a.state : a.quiet === undefined ? a.state : a.state === 'idle' ? 'quiet' : 'stale']++;
  }
  const parts = [
    count.working && `${count.working} working`,
    count.idle && `${count.idle} idle`,
    count.online && `${count.online} online`,
    count.relay && `${count.relay} via relay`,
    count.quiet && `${count.quiet} not listening`,
    count.stale && `${count.stale} busy, no check-in`,
    count.offline && `${count.offline} offline`,
  ].filter((p): p is string => !!p);
  const all = `${stripStack.length} agent${stripStack.length === 1 ? '' : 's'}`;
  const label = stripCardsCount ? parts.join(' · ') : parts.length === 1 ? `${all} ${parts[0].replace(/^\d+ /, '')}` : `${all} · ${parts.join(' · ')}`;
  // Compact chrome has room for one fact beside the faces: who is working, or how many there are.
  return { label, text: compactChrome ? count.working ? `${count.working} working` : all : label };
}

export type RosterStateView = { text: string; quietTitle?: string; isWorking: boolean };

/** The roster's short state beside an agent's name: "Idle · 9 min", "Working · just now", "Not listening". */
export function rosterState(a: AgentActivity, now: number): RosterStateView {
  if (a.state === 'offline') return { text: 'Offline', isWorking: false };
  if (a.state === 'relay') return { text: 'Reachable via relay', isWorking: false };
  if (a.state === 'online') return { text: 'Online', isWorking: false };
  const quietTitle = a.quiet !== undefined ? `No check-in for ${duration(a.quiet)}` : undefined;
  const text = a.state === 'idle'
    ? quietTitle ? 'Not listening' : `Idle · ${duration(now - a.since)}`
    : quietTitle ? 'Busy' : `Working · ${duration(now - a.since)}`;
  return { text, ...(quietTitle ? { quietTitle } : {}), isWorking: a.state === 'working' && !quietTitle };
}
