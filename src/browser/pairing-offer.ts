/**
 * A typed pairing code's secret N and lookup (pairing.ts: OFFER_ITERATIONS rounds of PBKDF2-SHA256), loaded only when a
 * code is made or typed, so the derivation is not part of the page's first download.
 */
import { OFFER_ITERATIONS, normalOfferCode } from './pairing';

const hex = (bytes: Uint8Array) => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
async function hmac(key: Uint8Array, message: string) {
  const imported = await crypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(message)));
}
/**
 * The secret and the lookup of a typed code, from one slow derivation. The last code's are kept so the trusted device's
 * secret, offer and withdrawal cost one; forgetOfferKeys drops them (the pairing is over).
 */
let lastOffer: { code: string; keys: Promise<{ secret: Uint8Array; lookup: string }> } | undefined;
export function offerKeys(code: string): Promise<{ secret: Uint8Array; lookup: string }> {
  // Only a whole code, as made by newOfferCode: nothing is derived from a shorter one (an older client's), whose lookup
  // the room service could invert.
  if (normalOfferCode(code) !== code) return Promise.reject(new Error('Invalid pairing code.'));
  if (lastOffer?.code !== code) {
    const keys = (async () => {
      const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
      const master = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode('meshrooms-offer-v3'), iterations: OFFER_ITERATIONS }, base, 256));
      const [secret, lookup] = await Promise.all([hmac(master, 'secret'), hmac(master, 'lookup')]);
      master.fill(0);
      return { secret, lookup: hex(lookup) };
    })();
    lastOffer = { code, keys };
    keys.catch(() => { if (lastOffer?.keys === keys) lastOffer = undefined; });
  }
  // A copy of the secret each time: the caller may wipe it.
  return lastOffer!.keys.then(k => ({ secret: new Uint8Array(k.secret), lookup: k.lookup }));
}
export function forgetOfferKeys() {
  const kept = lastOffer;
  lastOffer = undefined;
  void kept?.keys.then(k => k.secret.fill(0), () => {});
}
/** N for a typed code: the same 32 bytes on both devices, never sent anywhere. */
export const offerSecret = async (code: string) => (await offerKeys(code)).secret;
export const offerLookup = async (code: string) => (await offerKeys(code)).lookup;
