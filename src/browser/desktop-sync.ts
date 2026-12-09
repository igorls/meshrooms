import { DEVICE_ID, decodeSecret } from './pairing';
import { SYNC_KEY } from './prefs';
import { deviceId } from './protocol';

/**
 * The sync key this browser adds rooms to the paired app with (pairing.ts addLink), the browser device it belongs to, and
 * the app's public key (`app`), pinned from the first link of the pairing whose proof this browser checked: every later
 * link under this key is taken only for that key (desktop-pairing-run.ts, desktop-room-add.ts send it as `expectKey`),
 * so someone else holding the sync key, with a key of their own, gets nothing vouched for and no statement. Kept once a
 * room of a pairing linked, replaced by the next pairing, and deleted when this browser removes the app's device
 * (source.ts), or once a verified roster lists the app's device as removed, whichever device removed it (peers.ts,
 * forgetRemovedDesktopApp). *Add to desktop app* uses it only from that same device (a browser that lost its device key pairs again).
 * A pairing from before sync keys left none, and one from before the pin has no key pinned: both read as none, and the
 * room page offers to pair again, which makes a new sync key and pins the app's key in its first checked link. A sync
 * key kept for a long time is never trusted to pin whatever key links under it first.
 */
export type DesktopSync = { readonly device: string; readonly key: string; readonly app: string };
export function desktopSync(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): DesktopSync | undefined {
  try {
    const value: unknown = JSON.parse(storage?.getItem(SYNC_KEY) ?? 'null');
    if (!value || typeof value !== 'object') return undefined;
    const { device, key, app } = value as Record<string, unknown>;
    if (typeof device !== 'string' || !DEVICE_ID.test(device) || !decodeSecret(key) || typeof app !== 'string' || !app) return undefined;
    return { device, key: key as string, app };
  } catch { return undefined; }
}
export function saveDesktopSync(sync: DesktopSync, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage) {
  try { storage?.setItem(SYNC_KEY, JSON.stringify({ device: sync.device, key: sync.key, app: sync.app })); return true; } catch { return false; }
}
/** Deletes the sync key and the app's pinned key: the next pairing makes new ones. */
export function forgetDesktopSync(storage: Pick<Storage, 'removeItem'> | undefined = globalThis.localStorage) {
  try { storage?.removeItem(SYNC_KEY); } catch { /* Storage that can't be written: nothing kept to forget. */ }
}
let pinnedId: { app: string; id: string } | undefined;
/**
 * The desktop app this browser paired with, once a verified roster lists its device as removed (removed here or from
 * another device): its sync key and pinned key go, so no later link vouches for it, and the next Add to desktop app is
 * a new pairing, with the words. Whether it went.
 */
export async function forgetRemovedDesktopApp(removed: readonly { readonly id: string }[], storage: Pick<Storage, 'getItem' | 'removeItem'> | undefined = globalThis.localStorage): Promise<boolean> {
  if (!removed.length) return false;
  const paired = desktopSync(storage);
  if (!paired) return false;
  const id = pinnedId?.app === paired.app ? pinnedId.id : await deviceId(paired.app).catch(() => undefined);
  if (!id) return false;
  pinnedId = { app: paired.app, id };
  // Another tab can finish a new pairing while the old app's public key is being hashed.
  if (!removed.some(r => r.id === id) || desktopSync(storage)?.app !== paired.app) return false;
  forgetDesktopSync(storage);
  return true;
}
