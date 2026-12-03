/**
 * What sign-in (account.ts) and billing (billing.ts) share: reading a pushed token under a size limit, taking a compact
 * JWS apart, and checking RS256 against an issuer's published keys. Each issuer gets its own key set, so a key of one can
 * never verify a token of the other.
 */

export type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string };
export type Jwt = { header: Record<string, unknown>; claims: Record<string, unknown>; parts: string[] };

/** Keys are refetched for an unknown `kid` (a rotation) at most this often, whoever asks. */
export const FORCED_KEYS_MIN_MS = 60_000;
const KEYS_CACHE_MS = 3_600_000;
export const FETCH_TIMEOUT_MS = 10_000;
/** The largest JSON document taken from an issuer (a discovery document, a JWKS, billing's read API). */
export const JSON_MAX_BYTES = 64 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Reads a request's or a response's body under a strict byte ceiling, whatever Content-Length claims: undefined when it
 * is larger, and the rest is never read.
 */
export async function readText(message: { body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<string | undefined> {
  const reader = message.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > maxBytes) { await reader.cancel(); return undefined; }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

/** A compact JWS's header, claims and parts, or undefined when it isn't one. Nothing is verified here. */
export function decodeJwt(token: string): Jwt | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as unknown;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    return isObject(header) && isObject(claims) ? { header, claims, parts } : undefined;
  } catch { return undefined; }
}

/** GET a JSON document of at most JSON_MAX_BYTES, without following redirects. */
export async function getJson(fetcher: typeof fetch, url: string): Promise<unknown> {
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`${response.status}`); }
  const text = await readText(response, JSON_MAX_BYTES);
  if (text === undefined) throw new Error('too large');
  return JSON.parse(text);
}

/**
 * One issuer's signing keys, from its JWKS, cached for an hour. Only an RSA key meant for signatures (`use` sig) with
 * RS256 (`alg`) verifies; `strict` also refuses a key that leaves either out, or a token without a `kid`. A `kid` with no such key (a rotation)
 * refetches the keys at most once a minute, whoever asks, so forged tokens can't be turned into requests to the issuer.
 */
export class SigningKeys {
  private keys?: { value: Jwk[]; at: number };
  private lastForced = -Infinity;

  /** `url`: where the JWKS is (asked each time the keys are fetched, so it can come from a discovery document). */
  constructor(private readonly url: () => Promise<string>, private readonly options: { fetch: typeof fetch; now: () => number; strict?: boolean }) {}

  /** Whether `parts` (a decoded JWS) carry a valid RS256 signature by the key `kid`. Throws when no keys could ever be fetched. */
  async verify(parts: string[], kid: unknown): Promise<boolean> {
    const strict = this.options.strict === true;
    const signing = (key: Jwk) => key.kid === kid && (!strict || typeof kid === 'string') && key.kty === 'RSA'
      && (key.use === 'sig' || (!strict && key.use === undefined)) && (key.alg === 'RS256' || (!strict && key.alg === undefined));
    let keys = await this.load(false);
    if (!keys.some(signing) && this.options.now() - this.lastForced >= FORCED_KEYS_MIN_MS) {
      this.lastForced = this.options.now();
      keys = await this.load(true);
    }
    const jwk = keys.find(signing);
    if (!jwk) return false;
    try {
      const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, Buffer.from(parts[2], 'base64url'), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    } catch { return false; }
  }

  private async load(force: boolean): Promise<Jwk[]> {
    if (!force && this.keys && this.options.now() - this.keys.at < KEYS_CACHE_MS) return this.keys.value;
    try {
      const body = await getJson(this.options.fetch, await this.url()) as { keys?: unknown };
      if (!Array.isArray(body.keys)) throw new Error('no keys');
      this.keys = { value: body.keys.filter(isObject) as Jwk[], at: this.options.now() };
    } catch (error) {
      // A stale copy is better than none while the issuer has a moment.
      if (!this.keys) throw error;
    }
    return this.keys.value;
  }
}
