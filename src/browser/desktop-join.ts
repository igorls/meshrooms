/**
 * "Open in desktop app" on the hosted room page (internal/docs/design/desktop-first.md, "Join links open the app"). Once
 * this browser has paired with the desktop app (DesktopPairing sets PAIRED_FLAG), a room's page offers to open it there:
 * a plain link to `meshrooms://join?origin=<this site>&room=<id>`, which the app parses strictly (links.rs) and acts on
 * only through its own window. The site can't tell whether the app is installed, so this is a button the person presses,
 * never a redirect or a localhost probe.
 */

import { isSha256 } from './files';
import { HOST_PIN, JOIN_KEY } from './join-proof';
import { ADD_TRIES_KEY, PAIRED_FLAG, SYNC_KEY } from './prefs';
import { PAIRING_NOT_FOUND } from './protocol';

export { desktopSync, forgetDesktopSync, forgetRemovedDesktopApp, saveDesktopSync, type DesktopSync } from './desktop-sync';

/** Set once this browser paired with the desktop app (DesktopPairing). Read here to offer opening rooms in the app. */
export { ADD_TRIES_KEY, PAIRED_FLAG, SYNC_KEY };
export const DOWNLOAD_URL = 'https://github.com/igorls/meshrooms/blob/main/docs/desktop-shell.md#build';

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
 * Windows manifest names the NSIS installer itself (`sha256`), and the macOS one the app archive, with the DMG beside it
 * (`installerSha256`). New macOS manifests without a DMG (`installer: false` or no valid `installerSha256`) offer none,
 * while older pre-checksum manifests keep offering the sibling DMG. Only links on this same origin (or the shared hosted
 * release root) are taken, and `checksumsUrl` must live in the manifest version's own `/desktop/releases/<version>/`
 * folder alongside the installer.
 */
export type DesktopDownload = {
  readonly version: string;
  readonly url: string;
  readonly sha256?: string;
  readonly checksumsUrl?: string;
};
export type DesktopDownloads = { readonly windows?: DesktopDownload; readonly mac?: DesktopDownload };
export async function desktopDownloads(origin: string, fetcher: (url: string) => Promise<Pick<Response, 'ok' | 'json'>> = url => fetch(url, { cache: 'no-store' })): Promise<DesktopDownloads> {
  // The two hosted names share the same release directory and static update manifests.
  // Offer files on the origin the browser opened, including when the publisher used the other name.
  const hosted = ['https://meshrooms.ai', 'https://meshrooms.wormdb.dev'];
  const cleanUrl = (raw: unknown, allowRelative = false): URL | undefined => {
    if (typeof raw !== 'string' || !raw) return undefined;
    try {
      const asset = allowRelative && raw.startsWith('/') && !raw.startsWith('//') ? new URL(raw, origin) : new URL(raw);
      if (asset.username || asset.password || asset.search || asset.hash) return undefined;
      if (asset.origin === origin) return asset;
      return hosted.includes(origin) && hosted.includes(asset.origin) && asset.pathname.startsWith('/desktop/releases/')
        ? new URL(asset.pathname, origin)
        : undefined;
    } catch { return undefined; }
  };
  const read = async (platform: string, ext: string, shaKey: string, replace?: string): Promise<DesktopDownload | undefined> => {
    try {
      const response = await fetcher(`${origin}/desktop/${platform}/latest.json`);
      if (!response.ok) return undefined;
      const manifest: unknown = await response.json();
      if (!manifest || typeof manifest !== 'object') return undefined;
      const m = manifest as Record<string, unknown>;
      const asset = cleanUrl(m.url);
      if (typeof m.version !== 'string' || !m.version || m.installer === false || !asset?.pathname.endsWith(ext)) return undefined;
      const rawSha = m[shaKey], sha = isSha256(rawSha) ? rawSha : undefined;
      if (replace && !sha && ('sha256' in m || 'checksumsUrl' in m || 'installerSha256' in m || 'installer' in m)) return undefined;
      const sums = cleanUrl(m.checksumsUrl, true), dir = `/desktop/releases/${m.version}/`;
      const validSums = sums
        && /^(?!\.+$)[A-Za-z0-9._-]+$/.test(m.version)
        && asset.pathname.startsWith(dir)
        && !asset.pathname.slice(dir.length).includes('/')
        && sums.pathname === `${dir}SHA256SUMS.txt`;
      return {
        version: m.version,
        url: replace ? asset.href.slice(0, -ext.length) + replace : asset.href,
        ...(sha ? { sha256: sha } : {}),
        ...(validSums ? { checksumsUrl: sums.href } : {}),
      };
    } catch { return undefined; }
  };
  const [windows, mac] = await Promise.all([
    read('windows-x86_64', '.exe', 'sha256'),
    read('darwin-aarch64', '.app.tar.gz', 'installerSha256', '.dmg'),
  ]);
  return { ...(windows ? { windows } : {}), ...(mac ? { mac } : {}) };
}

/** Which installer to offer first: the browser's own system. */
export type DesktopPlatform = 'windows' | 'mac' | 'other';
export function desktopPlatform(nav: { readonly userAgent?: string; readonly platform?: string } | undefined = globalThis.navigator): DesktopPlatform {
  const text = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`;
  if (/Win/i.test(text)) return 'windows';
  if (/Mac/i.test(text) && !/iPhone|iPad/i.test(text)) return 'mac';
  return 'other';
}
