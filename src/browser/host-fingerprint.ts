import { HOST_PIN } from './join-proof';

/*
 * The fingerprint a person types to vouch for a new host (host-link.ts, RoomSession.takeNewHost), kept apart from
 * host-link.ts so that only what judges it (roster-gossip.ts, loaded on use; the person device) carries it.
 */

/** A host's fingerprint as the host reads it out: 32 to 64 hex characters, spaces, colons and dashes ignored. */
export function typedHostFingerprint(typed: unknown): string | undefined {
  if (typeof typed !== 'string' || typed.length > 256) return undefined;
  const value = typed.replace(/[\s:-]/g, '').toLowerCase();
  return HOST_PIN.test(value) && !/^0+$/.test(value) ? value : undefined;
}

/**
 * Whether a fingerprint the person typed names the host `pin` names: one is a prefix of the other, as for any host pin
 * (roster-check.ts samePin). Compared over the shorter of the two without stopping at the first difference.
 */
export function typedMatchesPin(typed: string, pin: string): boolean {
  if (!HOST_PIN.test(typed) || !HOST_PIN.test(pin)) return false;
  const n = Math.min(typed.length, pin.length);
  let diff = 0;
  for (let i = 0; i < n; i++) diff |= typed.charCodeAt(i) ^ pin.charCodeAt(i);
  return diff === 0;
}
