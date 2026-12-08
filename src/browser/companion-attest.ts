/**
 * A person's statement that a waiting companion device is theirs, for the host's devices (rooms where the host approves
 * devices, `hostApprovesDevices`).
 *
 * When a person types a companion's device code and the companion's code proof checks out for the key the room service
 * linked (device-code.ts), but the device waits for the host, the person's device signs, with its own device key:
 * `{ kind, room, request, member, device, key, by, at }`: that request, exactly that device id and key, the person's
 * member, the room, the signing device and when (its clock). It goes to the room service with `link {attest}`, which
 * keeps it with the request (`attestation: { by, at, sig }`); it is no secret.
 *
 * A host's device rebuilds the statement from the request row it shows (its id, its device id and key, the member it is
 * linked to, this room) and checks the signature with the key the host's verified roster lists for
 * `by`, a capable person's device under that very member. Only then is the row a confirmed companion,
 * and the host's admission bound to that key. A statement for another request, key, member or room, one older than a
 * request can wait, one for a device the verified roster removed, or one signed by a device the roster does not list
 * under that member, verifies for nothing; without a verified roster nothing verifies.
 *
 * The room service names the request ids, so within a statement's fifteen minutes it can show the same device, key and
 * member again as confirmed under the same id (after a decline, say); the host still decides. The roster's removals keep
 * a statement from standing for a device the host removed, once the verifying device has that roster: a removal the
 * service withholds from it is not seen.
 */
import { DEVICE_CODE_SKEW_MS, DEVICE_CODE_TTL_MS } from './device-code';
import { verify } from './protocol';
import { canonicalize } from './relay-crypto';
import type { TrustedDevices } from './roster-trust';

export type CompanionAttestation = { by: string; at: number; sig: string };
/**
 * How old a statement a host's device takes, and how far ahead of its clock: a code request waits ten minutes and is
 * linked within them, so a statement is never older than that, give or take the clocks' difference.
 */
export const ATTEST_MAX_AGE_MS = DEVICE_CODE_TTL_MS + DEVICE_CODE_SKEW_MS;
export const ATTEST_MAX_AHEAD_MS = DEVICE_CODE_SKEW_MS;

const HEX_64 = /^[a-f0-9]{64}$/;
export const isCompanionAttestation = (v: unknown): v is CompanionAttestation => !!v && typeof v === 'object'
  && typeof (v as CompanionAttestation).by === 'string' && HEX_64.test((v as CompanionAttestation).by)
  && Number.isSafeInteger((v as CompanionAttestation).at) && (v as CompanionAttestation).at > 0
  && typeof (v as CompanionAttestation).sig === 'string' && /^[A-Za-z0-9+/]{86}==$/.test((v as CompanionAttestation).sig);

export const companionAttestBody = (room: string, request: string, member: string, device: { id: string; publicKey: string }, by: string, at: number) =>
  canonicalize({ kind: 'meshrooms-companion-attest-v2', room, request, member, device: device.id, key: device.publicKey, by, at });

/** The statement this device (`by`, signing with `sign`) makes for `device`, waiting as `request`, as one of `member`'s devices in `room`. */
export async function signCompanionAttestation(sign: (value: unknown) => Promise<string>, room: string, request: string, member: string,
  device: { id: string; publicKey: string }, by: string, at = Date.now()): Promise<CompanionAttestation> {
  return { by, at, sig: await sign(companionAttestBody(room, request, member, device, by, at)) };
}

/**
 * Whether a waiting request's attestation stands for exactly that request and the device and member the row shows, in
 * `room`, signed by a person's device the verified roster (`trusted`) lists under that member, for a device that roster
 * has not removed.
 */
export async function verifyCompanionAttestation(input: {
  room: string;
  request: { id?: unknown; kind?: unknown; device?: { id?: unknown; publicKey?: unknown }; linkedMemberId?: unknown; attestation?: unknown };
  trusted: Pick<TrustedDevices, 'anchored' | 'roster' | 'listedHuman'>;
  rosterVerified: boolean;
  now?: number;
}): Promise<boolean> {
  const { request: r, trusted } = input, now = input.now ?? Date.now();
  if (!input.rosterVerified || !trusted.anchored || r.kind !== 'companion' || typeof r.linkedMemberId !== 'string') return false;
  if (typeof r.id !== 'string' || !r.id || typeof r.device?.id !== 'string' || typeof r.device.publicKey !== 'string' || !isCompanionAttestation(r.attestation)) return false;
  // A device the host removed comes back only by the host's own decision, never on a person's statement.
  if (trusted.roster?.body.removed?.some(d => d.id === r.device!.id)) return false;
  const a = r.attestation;
  if (now - a.at > ATTEST_MAX_AGE_MS || a.at - now > ATTEST_MAX_AHEAD_MS) return false;
  const signer = trusted.listedHuman(a.by);
  if (!signer || signer.memberId !== r.linkedMemberId || a.by === r.device.id) return false;
  return verify(signer.sign, companionAttestBody(input.room, r.id, r.linkedMemberId, { id: r.device.id, publicKey: r.device.publicKey }, a.by, a.at), a.sig);
}

/** The ids of the waiting companion requests among `requests` whose statement checks out (verifyCompanionAttestation). */
export async function attestedRequestsIn(input: {
  room: string; requests: readonly { id: string; attestation?: unknown }[];
  trusted: Parameters<typeof verifyCompanionAttestation>[0]['trusted']; rosterVerified: boolean; now: number;
}): Promise<string[]> {
  const ids: string[] = [];
  for (const r of input.requests) {
    if (r.attestation && await verifyCompanionAttestation({ room: input.room, request: r, trusted: input.trusted, rosterVerified: input.rosterVerified, now: input.now })) ids.push(r.id);
  }
  return ids;
}
