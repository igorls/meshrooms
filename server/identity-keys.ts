/**
 * Where a device keeps its private keys on disk: an agent's `identity.json` in its room folder, and the person's in the
 * person folder (the desktop app's daemon runs both).
 *
 * The keys are kept under the capability level of the release that wrote them (`keys["<level>"]`, with `keyLevel`),
 * never at the top level where releases before capability statements read `privateJwk`. A device's capability
 * statement says it runs the checks of that level (src/browser/relay-crypto.ts, DeviceCapability), and the room trusts
 * it by that statement. An older release must therefore never use those keys: it finds no `privateJwk` it can import
 * and refuses to run as that device, and a release that knows `keyLevel` refuses keys a newer release wrote.
 *
 * Moving them is done once, before anything is signed: the keys are written in the new place in a file beside this
 * one, read back and checked to be the same keys, and only then put in place of the file in one rename, so an
 * interrupted move leaves the old file whole and the next start moves it again. Raising DEVICE_CAPABILITY_LEVEL moves
 * them again, the same way, out of the place the release before reads.
 *
 * The public parts (`id`, `publicKey`, the encryption key binding) stay at the top level, where every release reads them.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { whileBusy } from './agent-install';
import { tryLock } from './locks';
import { DEVICE_CAPABILITY_LEVEL } from '../src/browser/relay-crypto';

/** The level the keys are kept under: this release's capability level. */
export const KEY_LEVEL = DEVICE_CAPABILITY_LEVEL;

/** A device's identity as the code uses it; the encryption key is missing only in a person file `person init` made. */
export type IdentityKeys = {
  id: string;
  publicKey: string;
  privateJwk: JsonWebKey;
  encPublicKey?: string;
  encPrivateJwk?: JsonWebKey;
  encVersion?: number;
  encSig?: string;
};
type LevelKeys = { privateJwk: JsonWebKey; encPrivateJwk?: JsonWebKey };

/** A key file a newer release wrote: this release does not use it, and does not write over it. */
export class NewerKeysError extends Error {
  override name = 'NewerKeysError';
  readonly code = 'KEYS_FROM_NEWER_RELEASE';
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isJwk = (value: unknown): value is JsonWebKey => isObject(value) && typeof value.d === 'string';

/** The file's content for `identity`, keys under `level`. */
export function storedIdentity(identity: IdentityKeys, level = KEY_LEVEL): Record<string, unknown> {
  const { privateJwk, encPrivateJwk, ...open } = identity;
  const keys: LevelKeys = { privateJwk, ...(encPrivateJwk ? { encPrivateJwk } : {}) };
  return { ...open, keyLevel: level, keys: { [String(level)]: keys } };
}

/**
 * The identity in a key file's content, and the level its keys are kept under (0: at the top level, as releases before
 * capability statements keep them). Throws NewerKeysError for keys kept under a level above `level`.
 */
export function parseIdentity(raw: unknown, level = KEY_LEVEL): { identity: IdentityKeys; level: number } {
  if (!isObject(raw) || typeof raw.id !== 'string' || typeof raw.publicKey !== 'string') throw new Error('The key file is not a device identity.');
  const open = {
    id: raw.id, publicKey: raw.publicKey,
    ...(typeof raw.encPublicKey === 'string' ? { encPublicKey: raw.encPublicKey } : {}),
    ...(typeof raw.encVersion === 'number' ? { encVersion: raw.encVersion } : {}),
    ...(typeof raw.encSig === 'string' ? { encSig: raw.encSig } : {}),
  };
  if (raw.keyLevel === undefined) {
    if (!isJwk(raw.privateJwk)) throw new Error('The key file has no signing key.');
    return { identity: { ...open, privateJwk: raw.privateJwk, ...(isJwk(raw.encPrivateJwk) ? { encPrivateJwk: raw.encPrivateJwk } : {}) }, level: 0 };
  }
  const kept = raw.keyLevel;
  if (typeof kept !== 'number' || !Number.isSafeInteger(kept) || kept < 1) throw new Error('The key file has an unknown key level.');
  if (kept > level) throw new NewerKeysError(`This device's keys were moved by a newer Meshrooms release (key level ${kept}); this release (key level ${level}) does not use them. Update Meshrooms to use this device.`);
  const keys = isObject(raw.keys) ? raw.keys[String(kept)] : undefined;
  if (!isObject(keys) || !isJwk(keys.privateJwk)) throw new Error('The key file has no signing key.');
  return { identity: { ...open, privateJwk: keys.privateJwk, ...(isJwk(keys.encPrivateJwk) ? { encPrivateJwk: keys.encPrivateJwk } : {}) }, level: kept };
}

const sameKeys = (a: IdentityKeys, b: IdentityKeys) =>
  a.id === b.id && a.publicKey === b.publicKey
  && JSON.stringify(a.privateJwk) === JSON.stringify(b.privateJwk)
  && JSON.stringify(a.encPrivateJwk ?? null) === JSON.stringify(b.encPrivateJwk ?? null)
  && (a.encPublicKey ?? null) === (b.encPublicKey ?? null) && (a.encVersion ?? null) === (b.encVersion ?? null) && (a.encSig ?? null) === (b.encSig ?? null);

/**
 * Puts `identity` in `path`, keys under `level`: written beside it first, read back and checked to hold the same keys,
 * then renamed over it. The old content stays whole until that rename. `rename` is for tests.
 */
function replaceIdentity(path: string, identity: IdentityKeys, level = KEY_LEVEL, rename: (from: string, to: string) => void = renameSync) {
  const temporary = join(dirname(path), `${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(storedIdentity(identity, level)), { mode: 0o600 });
    const back = parseIdentity(JSON.parse(readFileSync(temporary, 'utf8')), level);
    if (back.level !== level || !sameKeys(back.identity, identity)) throw new Error('The moved keys did not read back the same.');
    whileBusy(() => rename(temporary, path));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Writes a new key file at `path` (never over one), keys under `level`. */
export function writeNewIdentity(path: string, identity: IdentityKeys, level = KEY_LEVEL) {
  writeFileSync(path, JSON.stringify(storedIdentity(identity, level)), { mode: 0o600, flag: 'wx' });
}

/** A desktop daemon and several room runners can all open the same person identity. */
function withIdentityLock<T>(path: string, work: () => T): T {
  const lock = path + '.lock';
  const deadline = Date.now() + 5_000;
  while (!tryLock(lock, 'identity writer')) {
    if (Date.now() >= deadline) throw new Error('Another process is still updating the device identity.');
    Bun.sleepSync(20);
  }
  try { return work(); } finally { whileBusy(() => rmSync(lock, { force: true })); }
}

/** Adopt encryption keys another runner already saved while this one generated its candidate. */
export function saveIdentityUpgrade(path: string, previous: IdentityKeys, candidate: IdentityKeys): IdentityKeys {
  return withIdentityLock(path, () => {
    const stored = parseIdentity(JSON.parse(readFileSync(path, 'utf8'))).identity;
    if (stored.id !== previous.id || stored.publicKey !== previous.publicKey) throw new Error('The device identity changed during the key upgrade.');
    if (!sameKeys(stored, previous)) return stored;
    replaceIdentity(path, candidate);
    return candidate;
  });
}

/** Leftover files of a move that was cut short: they hold keys, so they do not stay. */
function removeLeftovers(path: string) {
  const prefix = `${basename(path)}.`;
  let names: string[] = [];
  try { names = readdirSync(dirname(path)); } catch { return; }
  for (const name of names) if (name.startsWith(prefix) && name.endsWith('.tmp')) rmSync(join(dirname(path), name), { force: true });
}

/**
 * The identity in the key file at `path`, its keys moved under `level` first when an older release kept them elsewhere.
 * Every reader of a device's private keys goes through this, so nothing is signed with keys an older release could
 * still use. Throws NewerKeysError for keys a newer release moved.
 */
export function readIdentityKeys(path: string, level = KEY_LEVEL, rename?: (from: string, to: string) => void): IdentityKeys {
  const read = () => parseIdentity(JSON.parse(readFileSync(path, 'utf8')), level);
  const first = read();
  if (first.level === level) return first.identity;
  return withIdentityLock(path, () => {
    const current = read();
    if (current.level === level) return current.identity;
    removeLeftovers(path);
    replaceIdentity(path, current.identity, level, rename);
    return read().identity;
  });
}
