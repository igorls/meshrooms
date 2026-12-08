/**
 * Binding a joining device's key to the link it joined with, so the room service cannot swap in a key of its own.
 *
 * A link a room's member makes carries a secret in its fragment (`k=`), which browsers never send to the room service:
 * a room link (`/r/<room>#k=…`) for people, and each agent connect link (`/agent/<room>#<token>&k=…`) for one agent. The
 * joining device sends, with its request or agent-redeem, `proof` = HMAC-SHA256(secret, "meshrooms-join-v1:" room ":"
 * its public key). The service stores it with the device and shows it to members, but without the secret it can make a
 * proof for no other key. The device that made the link holds the secret, checks the proof against the key the service
 * lists, and only then certifies the device or signs it into the roster (src/browser/peers.ts). A request without a
 * proof that checks out (an older link, or a link made on another device) is marked so, and waits for the host.
 */

/** A link secret: 32 random bytes, base64url without padding. */
export const JOIN_KEY = /^[A-Za-z0-9_-]{43}$/;
/**
 * A host pin (`h=`): the first 32 to 64 lowercase hex characters of the host device's id. Honest links carry 32; every hop
 * (the page, the app's links.rs, the CLI's link parsers, saved pins) takes only this shape and refuses any other.
 */
export const HOST_PIN = /^[0-9a-f]{32,64}$/;
/** A join proof: hex HMAC-SHA256. */
export const JOIN_PROOF = /^[a-f0-9]{64}$/;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');

export function newJoinKey(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

export const joinMessage = (roomId: string, publicKey: string) => `meshrooms-join-v1:${roomId}:${publicKey}`;

export async function joinProof(key: string, roomId: string, publicKey: string): Promise<string> {
  if (!JOIN_KEY.test(key)) throw new Error('Invalid link secret.');
  const hmacKey = await crypto.subtle.importKey('raw', unb64url(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(joinMessage(roomId, publicKey))));
}

/** Whether `proof` is the proof for `publicKey` in `roomId` under `key` (compared in full, never by prefix). */
export async function verifyJoinProof(key: string, roomId: string, publicKey: string, proof: unknown): Promise<boolean> {
  if (typeof proof !== 'string' || !JOIN_PROOF.test(proof) || !JOIN_KEY.test(key)) return false;
  const expected = await joinProof(key, roomId, publicKey);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ proof.charCodeAt(i);
  return diff === 0;
}

/** The host pin a room link carries: 32 hex characters of the host device's id (128 bits). */
export const INVITE_PIN_LENGTH = 32;

/**
 * The fragment of a room link a device shares: `k=` its link secret, and `h=` the pin of the host its verified roster
 * names when it holds one. Built the same way in a browser (src/browser/peers.ts) and by the desktop app's runner for
 * its page (server/browser-agent.ts pageTrust). The room service never sees either.
 */
export function roomLinkFragment(key: string, host: string | undefined): string {
  return `k=${key}${host && /^[0-9a-f]{64}$/.test(host) ? `&h=${host.slice(0, INVITE_PIN_LENGTH)}` : ''}`;
}

/** The link secret a URL's fragment carries (`k=`), if any. */
export function parseJoinKey(urlOrFragment: string): string | undefined {
  if (typeof urlOrFragment !== 'string') return undefined;
  const at = urlOrFragment.indexOf('#');
  const fragment = at >= 0 ? urlOrFragment.slice(at + 1) : urlOrFragment;
  // A repeated `k=` is no secret at all: the link was altered (link parsers refuse it outright).
  if (fragment.split('&').filter(part => part.startsWith('k=')).length > 1) return undefined;
  for (const part of fragment.split('&')) {
    const match = /^k=([A-Za-z0-9_-]{43})$/.exec(part);
    if (match) return match[1];
  }
  return undefined;
}
