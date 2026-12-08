import { deviceId } from './protocol';
import { domainError } from './errors';

/**
 * The device code a person types to add one of their own devices to a room (a companion request), bound to the new
 * device's key so the room service cannot put a key of its own behind it.
 *
 * - The new device makes the code c itself (8 random bytes, shown as 16 lowercase hex characters), a random salt s
 *   (16 bytes, hex) and notes when it made them (t, its own clock, ms). It shows c for DEVICE_CODE_TTL_MS by that clock and
 *   then no more, whatever the room service says about the request.
 * - It derives a master key m = PBKDF2-SHA256(c, salt, DEVICE_CODE_ITERATIONS). The salt names the protocol, both roles
 *   (the companion that shows the code and the device that types it), the room, the new device's public key, t and s: a
 *   code, or anything made from it, is good for that request only.
 *   From m: lookup = hex(HMAC(m, "lookup")) and the proof key P = HMAC(m, "proof").
 * - Its request carries `lookup`, `codeProof` = HMAC(P, "meshrooms-device-code-proof-v2:" room ":" its public key),
 *   `codeSalt` = s and `codeAt` = t. The code never leaves the device. A room link's proof (`proof`, join-proof.ts) goes
 *   beside it, in its own field.
 * - The device the person types c into asks the service for the salts of the room's waiting code requests
 *   (`link {codeRequests}`), at most MAX_CODE_REQUESTS of them, and derives one lookup for each that is fresh by its own
 *   clock. A longer list is refused outright, never cut down to some of it (see linkCandidates). It links with
 *   `link {lookups}`, gets back the linked device's key and code proof, and goes on only when that device's id is the
 *   hash of that key and the proof checks out for that key under the P of the request whose lookup matched.
 *
 * The room service sees the lookup, the proof, the salt and t. Finding c from them is a search of 2^64 codes at one PBKDF2
 * each, for that one request, which can start only once the request exists. Single use and expiry are kept by the
 * service and are no limit on the service itself; what limits it is that search and the companion's own ten minutes.
 *
 * The service can also list a waiting request of its own, a key, salt and time it chose, and so it can build ahead of
 * time a table of lookups for that one request: a typing device derives a lookup under it from the code the person
 * types, and a hit gives the service that code. Such a table serves one room, one key, one salt and one time, is good
 * only while the typing device takes that time as fresh (about twenty minutes, see codeRequestFresh), and costs 2^64
 * PBKDF2 derivations of DEVICE_CODE_ITERATIONS rounds for each such window.
 */

/** A device code as shown and typed: 16 lowercase hex characters (64 bits). */
export const DEVICE_CODE = /^[a-f0-9]{16}$/;
/** The lookup a request and a link carry: 64 lowercase hex characters. */
export const DEVICE_CODE_LOOKUP = /^[a-f0-9]{64}$/;
/** The per-request salt the companion makes: 32 lowercase hex characters (128 bits). */
export const DEVICE_CODE_SALT = /^[a-f0-9]{32}$/;
/** A code proof: hex HMAC-SHA256. */
export const DEVICE_CODE_PROOF = /^[a-f0-9]{64}$/;
/** PBKDF2-SHA256 iterations for the master key (OWASP's figure for PBKDF2-SHA256). */
export const DEVICE_CODE_ITERATIONS = 600_000;
/** How long the companion shows a code, by its own clock: then it is retired, whatever the service says. */
export const DEVICE_CODE_TTL_MS = 600_000;
/** How far the typing device lets another device's clock be off when it judges a request's age. */
export const DEVICE_CODE_SKEW_MS = 5 * 60_000;
/**
 * The most waiting code requests a typing device derives lookups for (one PBKDF2 each). The service lists at most this
 * many; a longer list is refused, not cut, so the bound never decides which request is left out.
 */
export const MAX_CODE_REQUESTS = 8;

/** What the companion keeps for its code request: the code, its salt, and when it made them by its own clock. */
export type DeviceCodeAsk = { code: string; salt: string; at: number };
/** A waiting code request as the service lists it for a device that types a code. */
export type CodeRequestCandidate = { deviceId: string; publicKey: string; salt: string; at: number };

const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export const isDeviceCodeAsk = (v: unknown): v is DeviceCodeAsk => !!v && typeof v === 'object'
  && typeof (v as DeviceCodeAsk).code === 'string' && DEVICE_CODE.test((v as DeviceCodeAsk).code)
  && typeof (v as DeviceCodeAsk).salt === 'string' && DEVICE_CODE_SALT.test((v as DeviceCodeAsk).salt)
  && Number.isSafeInteger((v as DeviceCodeAsk).at) && (v as DeviceCodeAsk).at > 0;

/** The salt: the protocol, both roles, the room, the new device's key, when it asked and its random salt. */
export const deviceCodeSalt = (roomId: string, publicKey: string, at: number, salt: string) =>
  `meshrooms-device-code-v2|companion|linking-device|${roomId}|${publicKey}|${at}|${salt}`;
export const codeProofMessage = (roomId: string, publicKey: string) => `meshrooms-device-code-proof-v2:${roomId}:${publicKey}`;

export function newDeviceCode(): string {
  return hex(crypto.getRandomValues(new Uint8Array(8)));
}
/** A new code with its salt, made at `now` by this device's clock. */
export function newDeviceCodeAsk(now = Date.now()): DeviceCodeAsk {
  return { code: newDeviceCode(), salt: hex(crypto.getRandomValues(new Uint8Array(16))), at: now };
}
/** Whether the companion still shows `ask` at `now`: made within DEVICE_CODE_TTL_MS by its own clock, and not ahead of it. */
export const deviceCodeLive = (ask: DeviceCodeAsk, now = Date.now()) => ask.at <= now + 60_000 && now - ask.at < DEVICE_CODE_TTL_MS;
/** Whether a typing device acts on a request made at `at`: within the ten minutes, give or take DEVICE_CODE_SKEW_MS. */
export const codeRequestFresh = (at: number, now = Date.now()) =>
  Number.isSafeInteger(at) && at - now <= DEVICE_CODE_SKEW_MS && now - at <= DEVICE_CODE_TTL_MS + DEVICE_CODE_SKEW_MS;

/** What a code makes for one request: the lookup the service matches, and the key the new device's proof is made with. */
export async function deviceCodeKeys(code: string, ctx: { roomId: string; publicKey: string; at: number; salt: string }): Promise<{ lookup: string; proofKey: string }> {
  if (!DEVICE_CODE.test(code)) throw new Error('Invalid device code.');
  if (!DEVICE_CODE_SALT.test(ctx.salt) || !Number.isSafeInteger(ctx.at) || typeof ctx.publicKey !== 'string' || !ctx.publicKey) throw new Error('Invalid device code request.');
  const password = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
  const master = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(deviceCodeSalt(ctx.roomId, ctx.publicKey, ctx.at, ctx.salt)), iterations: DEVICE_CODE_ITERATIONS }, password, 256));
  const key = await crypto.subtle.importKey('raw', master, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  master.fill(0);
  const mac = async (label: string) => new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(label)));
  return { lookup: hex(await mac('lookup')), proofKey: b64url(await mac('proof')) };
}

async function codeProof(proofKey: string, roomId: string, publicKey: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', unb64url(proofKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(codeProofMessage(roomId, publicKey))));
}

/** What a companion request carries for `ask`: the lookup, the proof of the requesting device's key, the salt and the time. */
export async function deviceCodeRequest(ask: DeviceCodeAsk, roomId: string, publicKey: string): Promise<{ lookup: string; codeProof: string; codeSalt: string; codeAt: number }> {
  const { lookup, proofKey } = await deviceCodeKeys(ask.code, { roomId, publicKey, at: ask.at, salt: ask.salt });
  return { lookup, codeProof: await codeProof(proofKey, roomId, publicKey), codeSalt: ask.salt, codeAt: ask.at };
}

/** Whether `proof` is the code proof a request in `roomId` would carry for `publicKey` under `proofKey` (compared in full). */
export async function verifyDeviceCodeProof(proofKey: string, roomId: string, publicKey: string, proof: unknown): Promise<boolean> {
  if (typeof proof !== 'string' || !DEVICE_CODE_PROOF.test(proof) || typeof publicKey !== 'string') return false;
  const expected = await codeProof(proofKey, roomId, publicKey);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ proof.charCodeAt(i);
  return diff === 0;
}

export const isCodeRequestCandidate = (v: unknown): v is CodeRequestCandidate => !!v && typeof v === 'object'
  && typeof (v as CodeRequestCandidate).deviceId === 'string' && typeof (v as CodeRequestCandidate).publicKey === 'string'
  && typeof (v as CodeRequestCandidate).salt === 'string' && DEVICE_CODE_SALT.test((v as CodeRequestCandidate).salt)
  && Number.isSafeInteger((v as CodeRequestCandidate).at);

/** A typed code's lookups for the waiting requests the service listed, each with what checks the device it names. */
export type CodeLink = { lookups: string[]; candidates: (CodeRequestCandidate & { lookup: string; proofKey: string })[] };

/** Thrown by linkCandidates for a list longer than MAX_CODE_REQUESTS. */
export class TooManyCodeRequests extends Error {
  constructor() { super('The room service listed more waiting device codes than this device checks.'); }
}

/**
 * The lookups `code` makes for the waiting code requests `listed` (the service's answer to `link {codeRequests}`), for the
 * requests made within the window by this device's clock. A list longer than MAX_CODE_REQUESTS, or not a list, throws
 * TooManyCodeRequests: taking only some would let the bound pick which request is left out. Undefined when no listed
 * request is fresh (there is nothing to link, so the code is not found).
 */
export async function linkCandidates(code: string, roomId: string, listed: unknown, now = Date.now()): Promise<CodeLink | undefined> {
  if (!Array.isArray(listed) || listed.length > MAX_CODE_REQUESTS) throw new TooManyCodeRequests();
  const candidates: CodeLink['candidates'] = [];
  for (const c of listed) {
    if (!isCodeRequestCandidate(c) || !codeRequestFresh(c.at, now)) continue;
    const keys = await deviceCodeKeys(code, { roomId, publicKey: c.publicKey, at: c.at, salt: c.salt });
    candidates.push({ deviceId: c.deviceId, publicKey: c.publicKey, salt: c.salt, at: c.at, ...keys });
  }
  return candidates.length ? { lookups: candidates.map(c => c.lookup), candidates } : undefined;
}

/**
 * The device the service linked for a typed code, when it is one of the candidates and proved its key under that
 * candidate's code: its id is the hash of its key, the linked key is the one the candidate's lookup was derived with,
 * and its code proof checks out.
 */
export async function linkedByCode(link: CodeLink, roomId: string, linked: unknown): Promise<{ id: string; publicKey: string } | undefined> {
  const l = linked as { id?: unknown; publicKey?: unknown; codeProof?: unknown } | undefined;
  if (typeof l?.id !== 'string' || typeof l.publicKey !== 'string') return undefined;
  // Nothing is signed or vouched for under an id that is not this key's own.
  try { if (await deviceId(l.publicKey) !== l.id) return undefined; } catch { return undefined; }
  for (const c of link.candidates) {
    if (c.publicKey !== l.publicKey || c.deviceId !== l.id) continue;
    if (await verifyDeviceCodeProof(c.proofKey, roomId, l.publicKey, l.codeProof)) return { id: l.id, publicKey: l.publicKey };
  }
  return undefined;
}

/** A link by device code that matched no fresh waiting request: the code is wrong or expired. */
export const DEVICE_CODE_NOT_FOUND = 'device-code-not-found';
/**
 * A link by device code whose answer did not prove the key it names. With an honest service this cannot happen, and the
 * service may already have linked a key of its own, so the person is told to check their devices and tell the host.
 */
export const DEVICE_CODE_UNVERIFIED = 'device-code-unverified';
/**
 * A device linked, by code or phone pairing, into a room that is not open on this device: nothing vouched for it and no
 * statement was made, so it is in the room (or waits) on the room service's word. Linked, not confirmed: told apart from
 * a success, and from a proof that failed.
 */
export const DEVICE_LINKED_ROOM_CLOSED = 'device-linked-room-closed';

/**
 * The link a code typed on this device makes (BrowserSource.command): the code as typed (spaces and upper case
 * allowed), checked against the room's waiting code requests `listed` returns. A wrong code, or a list longer than
 * MAX_CODE_REQUESTS, is "not found" (DEVICE_CODE_NOT_FOUND); the code itself never leaves this device.
 */
export async function codeLinkFor(code: unknown, roomId: string, listed: () => Promise<unknown>): Promise<CodeLink> {
  const typed = typeof code === 'string' ? code.replace(/\s+/g, '').toLowerCase() : '';
  if (!DEVICE_CODE.test(typed)) throw domainError(DEVICE_CODE_NOT_FOUND, 'Device code not found or expired.');
  let link: CodeLink | undefined;
  try { link = await linkCandidates(typed, roomId, ((await listed()) as { codeRequests?: unknown } | undefined)?.codeRequests); }
  catch (error) { if (error instanceof TooManyCodeRequests) throw domainError(DEVICE_CODE_NOT_FOUND, error.message); throw error; }
  if (!link) throw domainError(DEVICE_CODE_NOT_FOUND, 'Device code not found or expired.');
  return link;
}

/**
 * Refuses a link or request whose payload already carries what only a code typed or made on this device derives (a
 * lookup without the code it came from, a code proof, a salt, a statement): it would link or vouch for something this
 * device never checked (BrowserSource.command).
 */
export function refuseDerivedCodeFields(sent: Record<string, unknown>) {
  if (['lookup', 'lookups', 'codeRequests', 'attest', 'codeProof', 'codeSalt', 'codeAt'].some(k => sent[k] !== undefined)) {
    throw domainError(DEVICE_CODE_NOT_FOUND, 'A device code goes as the code itself.');
  }
}
