/**
 * Which decisions this device closes by itself, and when (docs/flows/decisions.md, "Closing").
 *
 * The asker's device closes its own as soon as they are due. The host's devices close the ones whose asker's device
 * hasn't: it is offline, or on a version from before the host's rules. Two closes made at once contest a decision, which
 * opens it again, so everyone takes a turn: the asker first, then the host's devices one after another.
 */
import { due, type Decision } from './decisions';

/** How long the host's device sees a decision due, with nobody closing it, before it does. */
export const HOST_CLOSES_AFTER_MS = 60_000;
/** How much longer each further device of the host waits. */
export const HOST_DEVICE_TURN_MS = 15_000;
/** Passes further apart than this mean the device slept: what it saw before doesn't count. Longer than a hidden tab's timers. */
const SLEPT_MS = 90_000;

export type CloserView = {
  deviceId: string;
  /** The member this device signs as, and the room's host, as the fold uses them. */
  memberId: string;
  ownerId?: string;
  devices: readonly { id: string; memberId: string }[];
  /** Devices whose votes reach this one now, over a direct connection or the relay. */
  reachable: readonly string[];
};

export class DecisionCloser {
  private readonly waiting = new Map<string, { seen: string; since: number }>();
  private lastPass = -Infinity;

  constructor(private readonly waitMs = HOST_CLOSES_AFTER_MS) {}

  /** The decisions to close now. Call it on every pass, whether or not anything changed. */
  take(decisions: readonly Decision[], view: CloserView, now: number): Decision[] {
    const own = decisions.filter(d => d.createdBy === view.memberId && due(d, now));
    return view.memberId === view.ownerId ? [...own, ...this.forOthers(decisions, view, now)] : own;
  }

  private forOthers(decisions: readonly Decision[], view: CloserView, now: number): Decision[] {
    // Votes and closes reach this device only through someone else's, so without one its view may be old.
    const reachable = view.devices.some(d => d.memberId !== view.memberId && view.reachable.includes(d.id));
    if (!reachable || now - this.lastPass > SLEPT_MS || now < this.lastPass) this.waiting.clear();
    this.lastPass = now;
    if (!reachable) return [];
    const mine = view.devices.filter(d => d.memberId === view.memberId).map(d => d.id).sort();
    const wait = this.waitMs + Math.max(0, mine.indexOf(view.deviceId)) * HOST_DEVICE_TURN_MS;
    const ready: Decision[] = [], open = new Set<string>();
    for (const d of decisions) {
      if (d.createdBy === view.memberId || !due(d, now)) continue;
      open.add(d.key);
      // A new vote or revision gives the asker's device its turn again.
      const seen = `${d.revision}:${(d.headHashes ?? []).join()}:${d.votes.map(v => v.op).join()}`;
      const held = this.waiting.get(d.key);
      if (held?.seen !== seen) this.waiting.set(d.key, { seen, since: now });
      else if (now - held.since >= wait) {
        ready.push(d);
        held.since = now; // If the close doesn't take, it waits a whole turn before trying again.
      }
    }
    for (const key of this.waiting.keys()) if (!open.has(key)) this.waiting.delete(key);
    return ready;
  }
}
