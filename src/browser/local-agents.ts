/** Framework-free helpers for local agent bindings, rooms, harnesses, and sessions. */
import { duration } from './activity';
import type { AgentBinding, AgentRoom, HarnessScan, HarnessSession, LocalAgent } from './source';

/** The identity behind a member of this room, when the person operates it from this computer. */
export function identityOfMember(listing: { agents: readonly LocalAgent[] } | undefined, roomId: string, memberId: string) {
  for (const agent of listing?.agents ?? []) {
    const room = agent.rooms.find(r => r.roomId === roomId && r.memberId === memberId);
    if (room) return { agent, room };
  }
  return undefined;
}

const FAILURES: Record<NonNullable<AgentBinding['reason']>, string> = {
  'bootstrap-failed': 'The new session could not start.',
  'bind-refused': 'The new session started, but it could not be bound to this room.',
  'not-finished': 'The new session did not finish starting.',
};

/** How the agent wakes in this room, in a few words: the chip's and the people list's line. */
export function wakeLabel(binding: AgentBinding): string {
  if (binding.state === 'starting') return 'Starting a new session';
  if (binding.state === 'failed') return 'New session failed';
  if (binding.wakes === 'on' && binding.listening === false) return 'Starting…';
  if (binding.wakes === 'on' && binding.delivery === 'desktop') return 'Messages arrive in Codex';
  return { unbound: 'No session yet', on: 'Wakes when addressed', off: 'Not waking', paused: 'Waking paused', halted: 'Waking stopped' }[binding.wakes];
}

/** The longer story of a binding, as plain sentences: what happens next, and why it stopped when it did. */
export function bindingLines(binding: AgentBinding): string[] {
  if (binding.state === 'starting') return ['Starting a new session for this room. This can take a few minutes.'];
  if (binding.state === 'failed') return [FAILURES[binding.reason ?? 'bootstrap-failed'], ...(binding.error ? [binding.error] : [])];
  const why = binding.offReason ? [binding.offReason] : [];
  switch (binding.wakes) {
    case 'unbound': return ['Not bound to a session yet, so nothing wakes it here.'];
    case 'on': return [binding.delivery === 'desktop' ? 'Room messages arrive in your existing Codex desktop chat, using that chat’s tools and approval settings.' : binding.kind === 'existing' ? 'Bound to one of your sessions. It wakes when someone addresses it.' : 'Bound to a new session. It wakes when someone addresses it.'];
    case 'off': return ['Not waking. It stays in the room.', ...why];
    case 'paused': return ['Waking is paused.', ...why];
    case 'halted': return ['Waking stopped and needs your attention in the Meshrooms app.', ...why];
  }
}

export function roomLine(room: AgentRoom): string {
  if (room.state === 'waiting') return 'Waiting for the host to let it in.';
  if (room.state === 'closed') return 'This room is closed.';
  if (room.state === 'removed') return 'Removed from this room.';
  return room.runner === 'down' ? 'In this room. Connecting from this computer…' : 'In this room.';
}

export const NOT_HERE: Record<string, string> = {
  'not-found': 'not found',
  'version-command-failed': 'version unknown',
  'unsupported-version': 'sessions unavailable',
  'listing-command-failed': 'sessions unavailable',
  'unsupported-schema': 'sessions unavailable',
};

export function harnessOption(h: HarnessScan): string {
  if (h.harness === 'exec') return `${h.label} (in the Meshrooms app)`;
  const version = h.version ? ` ${h.version}` : '';
  return !h.detected ? `${h.label} (${h.reason === 'not-found' ? 'not found' : 'not available'})` : h.reason && NOT_HERE[h.reason] ? `${h.label}${version} (${NOT_HERE[h.reason]})` : `${h.label}${version}`;
}

export function lastActive(session: HarnessSession, now: number): string | undefined {
  if (session.lastActiveAt) {
    const at = Date.parse(session.lastActiveAt);
    if (Number.isFinite(at)) {
      const ago = duration(now - at);
      return ago === 'just now' ? 'Active just now' : `Active ${ago} ago`;
    }
  }
  return session.lastActiveLabel ? `Active ${session.lastActiveLabel}` : undefined;
}
