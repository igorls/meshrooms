/**
 * Pairing the hosted browser with the desktop app (internal/docs/design/desktop-first.md, "Identity and pairing").
 * One convention for the browser, the room service and the app (desktop/src-tauri/src/pair.rs reads pair-words.json):
 *
 * - The browser makes a secret N of 32 random bytes, and a sync key K of 32 more (see "Adding a room later" below),
 *   and hands both to the app in the link
 *   `meshrooms://pair?v=3&origin=<origin>&name=<name>&device=<browser device id>&rooms=<uuid,uuid>&secret=<N>&sync=<K>`:
 *   the browser's device id is its one identity key's id (64 lowercase hex), N and K are base64url without padding (43
 *   chars). The app still takes v=2, the same link without K, from browsers that predate it.
 * - The app's companion request in a room carries `pairing: hex(HMAC-SHA256(key = N, "meshrooms-pair-v2:" + roomId +
 *   ":" + appPublicKey + ":" + browserDeviceId))` (pairingProof), never N: appPublicKey is the requesting device's key as
 *   the room service stores it (base64 of the raw P-256 point). The browser then links each of its rooms with
 *   `link {pairing: N}`, and the room service recomputes the proof for each companion request waiting there with that
 *   request's own key, the room, and the LINKING device's id. A copied proof is worth nothing to another device or in
 *   another room, nobody makes a valid one without N, and only the browser device the link named can link it. The room
 *   service never shows a proof to anyone, the requester included.
 * - Both compare four key-bound words (`pairingSas`): four words of pair-words.json (256 words), word i being byte i of
 *   sha256("meshrooms-sas-v1:" ++ N ++ the app's raw public key). The app computes them from its own key once it sends
 *   its requests; the browser previews the app's waiting request (`link {pairing: N, preview: true, desktop: true}`) and
 *   computes them from the request's key, then links and pins only that key (`expectKey`). A swapped key produces
 *   different words, closing the trust-on-first-use gap of the earlier N-only phrase (`pairingPhrase`).
 */
import { PAIRING_NOT_FOUND, deviceId, type PairingPreview } from './protocol';
/** The word list (pair-word-list.ts), loaded when a phrase is first shown. */
const pairWords = () => import('./pair-word-list').then(m => m.PAIR_WORDS);
export const PAIRING_VERSION = '3';
/** How long the browser keeps the pairing open (the requests themselves expire after 10 minutes). */
export const PAIRING_TTL_MS = 15 * 60_000;
/** Rooms one pairing link names at most. */
export const PAIRING_MAX_ROOMS = 64;
/** The display name in a pairing link, in code points. */
export const PAIRING_NAME_MAX = 64;
/** The secret as it travels: base64url without padding. */
export const PAIRING_SECRET = /^[A-Za-z0-9_-]{43}$/;
/** The proof the app's requests carry, and a device id: 64 lowercase hex. */
export const PAIRING_PROOF = /^[a-f0-9]{64}$/;
export const DEVICE_ID = /^[a-f0-9]{64}$/;
/** What a request's proof is a MAC of: the room, the requesting device's key and the browser device that may link it. */
export const pairingMessage = (roomId: string, publicKey: string, browserDeviceId: string) => `meshrooms-pair-v2:${roomId}:${publicKey}:${browserDeviceId}`;

const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));

export function encodeSecret(secret: Uint8Array) {
  return btoa(String.fromCharCode(...secret)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** The 32 bytes of a secret, or undefined when it isn't one (only the canonical spelling of 32 bytes is accepted). */
export function decodeSecret(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || !PAIRING_SECRET.test(text)) return undefined;
  const bytes = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0));
  return bytes.length === 32 && encodeSecret(bytes) === text ? bytes : undefined;
}
export function newSecret() { return crypto.getRandomValues(new Uint8Array(32)); }
/** The proof a device with `publicKey` sends with its companion request in `roomId` (see the top of this file). */
export async function pairingProof(secret: Uint8Array, roomId: string, publicKey: string, browserDeviceId: string) {
  const key = await crypto.subtle.importKey('raw', secret as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(pairingMessage(roomId, publicKey, browserDeviceId))));
}
export async function pairingPhrase(secret: Uint8Array) {
  const digest = await sha256(new Uint8Array([...new TextEncoder().encode('phrase:'), ...secret])), words = await pairWords();
  return [0, 1, 2, 3].map(i => words[digest[i]]).join(' ');
}
/** A typed phrase as compared: lower case, words separated by single spaces. */
export const normalPhrase = (typed: string) => typed.toLowerCase().split(/[\s,.-]+/).filter(Boolean).join(' ');

/** Controls, bidi overrides and invisible formatting, which a name must never carry into the app's window. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
export function pairingName(name: string) {
  return [...name.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim()].slice(0, PAIRING_NAME_MAX).join('').trim();
}

export function pairLink(input: { origin: string; name: string; device: string; rooms: string[]; secret: Uint8Array; sync: Uint8Array }) {
  const rooms = [...new Set(input.rooms)].slice(0, PAIRING_MAX_ROOMS);
  const query = new URLSearchParams({ v: PAIRING_VERSION, origin: input.origin, name: pairingName(input.name) || 'Meshrooms', device: input.device, rooms: rooms.join(','),
    secret: encodeSecret(input.secret), sync: encodeSecret(input.sync) });
  return `meshrooms://pair?${query}`;
}

/**
 * Adding a room later, with no phrase (internal/docs/design/desktop-first.md, "Rooms added after pairing"). A pairing
 * leaves the browser and the app one more shared key, the sync key K: 32 random bytes the browser makes and hands over
 * in the pairing link only. The room service never sees it (unlike N, which the browser sends it to link), so neither it
 * nor anything that reads its traffic can make an add link. The browser keeps K once a room of that pairing linked; the
 * app once that pairing asked in a room.
 *
 * - *Add to desktop app* sends `meshrooms://add?v=1&origin=<origin>&room=<uuid>&device=<browser device id>&at=<ms>&mac=<hex>`,
 *   where mac = hex(HMAC-SHA256(K, "meshrooms-add-v1:" + origin + ":" + room + ":" + device + ":" + at)). The app acts on it
 *   only when the MAC checks out under one of its keys, the device and room service are the paired ones, and `at` is at
 *   most ADD_TTL_MS old: anything else that fires such a link gets nothing done.
 * - The app then asks to join that room as a companion exactly as a pairing does (pairingProof), with the room secret
 *   N' = HMAC-SHA256(K, "meshrooms-add-secret-v1:" + room + ":" + at) in place of N, and the browser links it with N'.
 *   The room service sees N', which is good for that room and moment only; K never leaves the two devices.
 */
export const ADD_VERSION = '1';
/** How old an add link may be when the app reads it (a companion request waits 10 minutes too). */
export const ADD_TTL_MS = 10 * 60_000;
/** How far ahead of the app's clock an add link may be: both run on the same computer. */
export const ADD_SKEW_MS = 60_000;
/** An add link's time: milliseconds since the epoch, as decimal digits with no leading zero. */
export const ADD_AT = /^[1-9][0-9]{0,15}$/;
/** The label the app's companion requests carry, and so its devices in a room. */
export const APP_DEVICE_LABEL = 'Meshrooms app';

export async function hmac(key: Uint8Array, message: string) {
  const imported = await crypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(message)));
}
export const addMessage = (origin: string, roomId: string, browserDeviceId: string, at: string) => `meshrooms-add-v1:${origin}:${roomId}:${browserDeviceId}:${at}`;
/** The MAC an add link carries, as 64 lowercase hex. */
export const addMac = async (key: Uint8Array, origin: string, roomId: string, browserDeviceId: string, at: string) => hex(await hmac(key, addMessage(origin, roomId, browserDeviceId, at)));
/** N' for one add: the secret the app's request answers and the browser links with. */
export const roomSecret = (key: Uint8Array, roomId: string, at: string) => hmac(key, `meshrooms-add-secret-v1:${roomId}:${at}`);
/**
 * Binding the app's key, which neither N nor N' does: the room service sees those when the browser links, and could then
 * make a pairing proof for a key of its own. The app's companion request also carries `proof` = joinProof(B, room, its
 * public key) (src/browser/join-proof.ts), where B = base64url(HMAC-SHA256(K, "meshrooms-pair-bind-v1:" + room)) comes
 * from the sync key K, which never leaves the two devices. The room service returns the linked device's proof with the
 * link answer; the browser counts the link as its own check of that key only when the proof checks out under B, and
 * vouches for nothing when it does not. The phrase the person types in the app is unchanged.
 */
export async function pairBindKey(key: Uint8Array, roomId: string) {
  return encodeSecret(await hmac(key, `meshrooms-pair-bind-v1:${roomId}`));
}
export async function addLink(input: { origin: string; room: string; device: string; at: string; key: Uint8Array }) {
  const mac = await addMac(input.key, input.origin, input.room, input.device, input.at);
  return `meshrooms://add?${new URLSearchParams({ v: ADD_VERSION, origin: input.origin, room: input.room, device: input.device, at: input.at, mac })}`;
}

/**
 * Key-bound words (the words the person compares when linking a phone, replacing `pairingPhrase` for it): four words of
 * pair-words.json, word i being byte i of sha256("meshrooms-sas-v1:" ++ N ++ the requesting device's raw public key). The
 * phone computes them from its own key, the trusted device from the key `link {pairing, preview: true}` returns for the
 * request that answers the code. Someone who photographed the code and asks from another key gets other words than the
 * phone shows. They are that check only, never proof of the phone's key: 32 bits, and the key they are computed from is
 * the room service's word. What binds the key is the phone's proof under the bind key (phone-pairing.ts phoneKeys). The room
 * service never sees N (the phone link goes by L), so it cannot compute the words for a key of its own.
 */
export async function pairingSas(secret: Uint8Array, publicKey: string) {
  const key = Uint8Array.from(atob(publicKey), c => c.charCodeAt(0));
  const digest = await sha256(new Uint8Array([...new TextEncoder().encode('meshrooms-sas-v1:'), ...secret, ...key])), words = await pairWords();
  return [0, 1, 2, 3].map(i => words[digest[i]]).join(' ');
}

/**
 * What the browser learns of the desktop app that answered a pairing link: its label, its key's id (hashed on this
 * device from `publicKey`, never read from the room service's `deviceId`), its public key, and the key-bound words
 * (`pairingSas`) computed from the pairing secret and that key.
 */
export type DesktopSeen = { label: string; deviceId: string; publicKey: string; words: string };
export type DesktopPreviewLinker = (
  roomId: string,
  secret: string,
  options: { preview: true; desktop: true },
) => Promise<Record<string, unknown>>;

/**
 * The browser asks the room service which desktop app request answers the pairing secret (`link {pairing: N, preview:
 * true, desktop: true}`), without linking it, and computes the key-bound comparison words (`pairingSas`) from the
 * secret and the request's key. Someone who stole the pairing link and asked from another key gets different words than
 * the real desktop app shows. `undefined`: no room has the app's request yet. A miss counts against the room's wrong-code
 * budget, so at most `tries` rooms are checked.
 */
export async function previewDesktop(input: {
  rooms: string[];
  secret: Uint8Array;
  link: DesktopPreviewLinker;
  tries?: number;
}): Promise<DesktopSeen | undefined> {
  const text = encodeSecret(input.secret);
  for (const id of input.rooms.slice(0, input.tries ?? 4)) {
    try {
      const answer = (await input.link(id, text, { preview: true, desktop: true })).preview as Partial<PairingPreview> | undefined;
      if (!answer || typeof answer.publicKey !== 'string') continue;
      const keyId = await deviceId(answer.publicKey).catch(() => undefined);
      if (!keyId) continue;
      return {
        label: typeof answer.label === 'string' ? answer.label : APP_DEVICE_LABEL,
        deviceId: keyId,
        publicKey: answer.publicKey,
        words: await pairingSas(input.secret, answer.publicKey),
      };
    } catch (error) {
      if ((error as { code?: string }).code !== PAIRING_NOT_FOUND) throw error;
    }
  }
  return undefined;
}

/**
 * A typed pairing code (`pair-offer` in the room service): 16 characters of Crockford base32 (80 bits of randomness),
 * shown as XXXX-XXXX-XXXX-XXXX. Neither the code nor the secret it makes ever reaches the room service: the trusted
 * device sends `offerLookup(code)` to file the offer, the phone sends the same lookup to redeem it, and both derive the
 * pairing secret N from the code itself, so the phone link above is unchanged.
 *
 * The lookup and N come from one PBKDF2-SHA256 derivation of the code at OFFER_ITERATIONS. Its salt cannot depend on
 * anything per offer: the phone derives the lookup before it knows anything else, so any salt would reach it through
 * the room service, which could pick one it computed for. So the derivation is the same for everyone, and a table built
 * once inverts every lookup ever filed: what keeps that out of reach is the code's size. At 80 bits, such a table, or a
 * search for one lookup, is 2^80 derivations of 600,000 rounds each. A shorter code is never derived from (offerKeys).
 * Both commands carry `v: OFFER_VERSION`; the room service refuses an offer or a redeem without it (an older client,
 * whose code was shorter or whose lookup was made without the slow derivation).
 */
export const OFFER_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const OFFER_CODE_LENGTH = 16;
/** The bits of randomness a code holds: five per character (32 symbols). */
export const OFFER_CODE_BITS = OFFER_CODE_LENGTH * Math.log2(OFFER_ALPHABET.length);
export const OFFER_VERSION = 3;
export const OFFER_ITERATIONS = 600_000;
/** How long the room service keeps an offer, and the most rooms one names (the phone asks in each). */
export const OFFER_TTL_MS = 5 * 60_000;
export const OFFER_MAX_ROOMS = 8;
/** The lookup the room service files an offer under: 64 lowercase hex. */
export const OFFER_LOOKUP = /^[a-f0-9]{64}$/;
export function newOfferCode() {
  // 32 symbols, so one random byte masked to five bits is uniform.
  return [...crypto.getRandomValues(new Uint8Array(OFFER_CODE_LENGTH))].map(b => OFFER_ALPHABET[b & 31]).join('');
}
/** A code as shown and typed: groups of four, XXXX-XXXX-XXXX-XXXX. */
export const showOfferCode = (code: string) => code.match(/.{1,4}/g)?.join('-') ?? '';
/** A typed code as compared: case and separators ignored, I and L read as 1, O as 0 (Crockford); undefined when it can't be one. */
export function normalOfferCode(typed: string) {
  const code = typed.toUpperCase().replace(/[\s.-]+/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  return code.length === OFFER_CODE_LENGTH && [...code].every(c => OFFER_ALPHABET.includes(c)) ? code : undefined;
}
/** The slow derivation of a typed code's secret and lookup lives in pairing-offer.ts, loaded when a code is made or typed. */
