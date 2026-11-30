/**
 * "Open in Meshrooms" on the hosted room page (internal/docs/design/desktop-first.md, "Join links open the app"). Once
 * this browser has paired with the desktop app (DesktopPairing sets PAIRED_FLAG), a room's page offers to open it there:
 * a plain link to `meshrooms://join?origin=<this site>&room=<id>`, which the app parses strictly (links.rs) and acts on
 * only through its own window. The site can't tell whether the app is installed, so this is a button the person presses,
 * never a redirect or a localhost probe.
 */

import { DEVICE_ID, decodeSecret } from './pairing';

/** Set once this browser paired with the desktop app (DesktopPairing). Read here to offer opening rooms in the app. */
export const PAIRED_FLAG = 'meshrooms:paired';
export const DOWNLOAD_URL = 'https://github.com/igorls/meshrooms/releases';

/** The app's join link for a room of this site. */
export function joinLink(origin: string, roomId: string) {
  return `meshrooms://join?${new URLSearchParams({ origin, room: roomId })}`;
}

/** Whether this browser paired with the desktop app. Storage that can't be read means no. */
export function pairedHere(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage) {
  try { return storage?.getItem(PAIRED_FLAG) === '1'; } catch { return false; }
}

/**
 * The sync key this browser adds rooms to the paired app with (pairing.ts addLink), and the browser device it belongs to:
 * kept once a room of a pairing linked. *Add to Meshrooms* uses it only from that same device (a browser that lost its
 * device key pairs again). A pairing from before sync keys left none: the room page then offers to pair again.
 */
export const SYNC_KEY = 'meshrooms:desktop-sync';
export type DesktopSync = { readonly device: string; readonly key: string };
export function desktopSync(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): DesktopSync | undefined {
  try {
    const value: unknown = JSON.parse(storage?.getItem(SYNC_KEY) ?? 'null');
    if (!value || typeof value !== 'object') return undefined;
    const { device, key } = value as Record<string, unknown>;
    return typeof device === 'string' && DEVICE_ID.test(device) && decodeSecret(key) ? { device, key: key as string } : undefined;
  } catch { return undefined; }
}
export function saveDesktopSync(sync: DesktopSync, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage) {
  try { storage?.setItem(SYNC_KEY, JSON.stringify({ device: sync.device, key: sync.key })); return true; } catch { return false; }
}

/**
 * What Add to Meshrooms spent per room (web/src/app/features/desktop-pairing/desktop-room-add.ts), kept across reloads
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
