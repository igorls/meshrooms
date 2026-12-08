/**
 * "Open in desktop app" on the hosted room page (internal/docs/design/desktop-first.md, "Join links open the app"). Once
 * this browser has paired with the desktop app (DesktopPairing sets PAIRED_FLAG), a room's page offers to open it there:
 * a plain link to `meshrooms://join?origin=<this site>&room=<id>`, which the app parses strictly (links.rs) and acts on
 * only through its own window. The site can't tell whether the app is installed, so this is a button the person presses,
 * never a redirect or a localhost probe.
 */

import { HOST_PIN, JOIN_KEY } from './join-proof';
import { DEVICE_ID, decodeSecret } from './pairing';
import { PAIRING_NOT_FOUND, deviceId } from './protocol';

/** Set once this browser paired with the desktop app (DesktopPairing). Read here to offer opening rooms in the app. */
export const PAIRED_FLAG = 'meshrooms:paired';
export const DOWNLOAD_URL = 'https://github.com/igorls/meshrooms/releases';

/**
 * The app's join link for a room of this site. `proof`: the secret (`k`) and host pin (`h`) of the room link this page was
 * opened from, carried to the app (links.rs) so its join proves its key to the host and pins the room's host. Each goes
 * in only in the shape every hop checks (join-proof.ts JOIN_KEY, HOST_PIN); the link goes to the app,
 * never to the room service.
 */
export function joinLink(origin: string, roomId: string, proof: { readonly key?: string; readonly pin?: string } = {}) {
  const params = new URLSearchParams({ origin, room: roomId });
  if (proof.key !== undefined && JOIN_KEY.test(proof.key)) params.set('k', proof.key);
  if (proof.pin !== undefined && HOST_PIN.test(proof.pin)) params.set('h', proof.pin);
  return `meshrooms://join?${params}`;
}

/** Whether this browser paired with the desktop app. Storage that can't be read means no. */
export function pairedHere(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage) {
  try { return storage?.getItem(PAIRED_FLAG) === '1'; } catch { return false; }
}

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
export const SYNC_KEY = 'meshrooms:desktop-sync';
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
  if (pinnedId?.app !== paired.app) {
    const id = await deviceId(paired.app).catch(() => undefined);
    if (!id) return false;
    pinnedId = { app: paired.app, id };
  }
  if (!removed.some(r => r.id === pinnedId!.id)) return false;
  forgetDesktopSync(storage);
  return true;
}

/**
 * What a desktop pairing or Add to desktop app does when the room service refuses its link (desktop-pairing-run.ts,
 * desktop-room-add.ts), by the codes the service sends (server/browser/lobby.ts, http.ts): `not-asked`, no request in
 * the room answers the link yet (the app has not asked, or is in the room already), so it tries again later;
 * `limited`, this device spent the room's wrong-code budget, or the service is busy, so it backs off. Anything else is
 * a failure, said as it is.
 */
export function desktopLinkMiss(error: unknown): 'not-asked' | 'limited' | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (code === PAIRING_NOT_FOUND) return 'not-asked';
  if (code === 'too-many-link-failures' || code === 'rate-limited') return 'limited';
  return undefined;
}

/**
 * What Add to desktop app spent per room (web/src/app/features/desktop-pairing/desktop-room-add.ts), kept across reloads
 * and tabs, since the room service counts a device's wrong codes per room for 10 minutes whatever the page does: the
 * misses since `since`, and when a request was left to the room's host. Entries older than `keep` are dropped.
 */
export const ADD_TRIES_KEY = 'meshrooms:desktop-add-tries';
export type AddTries = Partial<Record<string, { count: number; since: number; host?: number }>>;
export function readAddTries(storage: Pick<Storage, 'getItem'> | undefined, now: number, keep: number): AddTries {
  try {
    const value: unknown = JSON.parse(storage?.getItem(ADD_TRIES_KEY) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: AddTries = {};
    for (const [room, entry] of Object.entries(value as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const { count, since, host } = entry as Record<string, unknown>;
      if (typeof count !== 'number' || typeof since !== 'number' || !(count >= 0)) continue;
      const hostAt = typeof host === 'number' && now - host < keep ? host : undefined;
      if (now - since < keep || hostAt !== undefined) out[room] = { count: now - since < keep ? count : 0, since, ...(hostAt !== undefined ? { host: hostAt } : {}) };
    }
    return out;
  } catch { return {}; }
}
export function saveAddTries(tries: AddTries, storage: Pick<Storage, 'setItem'> | undefined) {
  try { storage?.setItem(ADD_TRIES_KEY, JSON.stringify(tries)); } catch { /* A private window may refuse: the page's own count still holds. */ }
}

/**
 * The desktop app's installers, from the update manifests this room service publishes (docs/desktop-updates.md): the
 * Windows manifest names the NSIS installer itself, and the macOS one the app archive, with the DMG beside it. Only
 * links on this same origin are taken; a platform whose manifest is missing or odd is left out.
 */
export type DesktopDownload = { readonly version: string; readonly url: string };
export type DesktopDownloads = { readonly windows?: DesktopDownload; readonly mac?: DesktopDownload };
export async function desktopDownloads(origin: string, fetcher: (url: string) => Promise<Pick<Response, 'ok' | 'json'>> = url => fetch(url, { cache: 'no-store' })): Promise<DesktopDownloads> {
  const read = async (platform: string): Promise<DesktopDownload | undefined> => {
    try {
      const response = await fetcher(`${origin}/desktop/${platform}/latest.json`);
      if (!response.ok) return undefined;
      const manifest: unknown = await response.json();
      if (!manifest || typeof manifest !== 'object') return undefined;
      const { version, url } = manifest as Record<string, unknown>;
      return typeof version === 'string' && typeof url === 'string' && new URL(url).origin === origin ? { version, url } : undefined;
    } catch { return undefined; }
  };
  const [windows, mac] = await Promise.all([read('windows-x86_64'), read('darwin-aarch64')]);
  return {
    ...(windows && windows.url.endsWith('.exe') ? { windows } : {}),
    ...(mac && mac.url.endsWith('.app.tar.gz') ? { mac: { version: mac.version, url: mac.url.replace(/\.app\.tar\.gz$/, '.dmg') } } : {}),
  };
}

/** Which installer to offer first: the browser's own system. */
export type DesktopPlatform = 'windows' | 'mac' | 'other';
export function desktopPlatform(nav: { readonly userAgent?: string; readonly platform?: string } | undefined = globalThis.navigator): DesktopPlatform {
  const text = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`;
  if (/Win/i.test(text)) return 'windows';
  if (/Mac/i.test(text) && !/iPhone|iPad/i.test(text)) return 'mac';
  return 'other';
}
