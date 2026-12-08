import { InjectionToken } from '@angular/core';
import { isRtlLocale } from '../platform/i18n/direction';
import { readLocalePref, resolveFormatLocale, resolveLocale } from '../state/prefs/locale-pref';
import { keepRoomLink, readRoomLink } from '../state/prefs/room-link-pref';

/**
 * The pin a room gets from an altered link (a repeated `h=` or `k=`, or either in a shape no link carries): all zeros,
 * which no device id (a SHA-256) is.
 */
export const REFUSED_PIN = '0'.repeat(64);
/** A room link's secret (src/browser/join-proof.ts JOIN_KEY) and host pin (HOST_PIN), in the shapes every hop checks. */
const LINK_KEY = /^[A-Za-z0-9_-]{43}$/;
const LINK_PIN = /^[0-9a-f]{32,64}$/;
const ROOM_PATH = /^\/r\/([a-f0-9-]{36})$/;

/** This tab's sessionStorage, or null where there is none (a stub window) or it can't be read. */
function sessionStore(win: Window): Storage | null {
  try {
    return 'sessionStorage' in win ? win.sessionStorage : null;
  } catch {
    return null;
  }
}
/** The secret and pin of the link this page was opened from for a room, for the app's join link (desktop-join.ts joinLink). */
export function linkProofOf(entry: Pick<EntryContext, 'joinKeys' | 'hostPins'> | null | undefined, roomId: string): { key?: string; pin?: string } {
  const key = entry?.joinKeys && Object.hasOwn(entry.joinKeys, roomId) ? entry.joinKeys[roomId] : undefined;
  const pin = entry && Object.hasOwn(entry.hostPins, roomId) ? entry.hostPins[roomId] : undefined;
  return { ...(key ? { key } : {}), ...(pin ? { pin } : {}) };
}

/** What the identity service sent back to this page after a sign-in (`/api/account/callback`). */

export type AccountCallback = { readonly state: string; readonly code: string } | { readonly error: string };

export interface EntryContext {
  readonly isLocal: boolean;
  readonly accessTicket: string | null;
  readonly pairLink: string | null;
  readonly hostPins: Readonly<Record<string, string>>;
  /**
   * The host pins of a room link opened in this very page load (not kept from an earlier one in this tab): only these
   * let a device whose roster fell out of the history the room service keeps take the room's current roster again.
   */
  readonly freshPins?: Readonly<Record<string, string>>;
  /** A room link's secret (`#k=`, src/browser/join-proof.ts), by room: the join request proves this device's key with it. */
  readonly joinKeys?: Readonly<Record<string, string>>;
  readonly createRoomHash: boolean;
  readonly desktopAppHash: boolean;
  readonly accountCallback?: AccountCallback | null;
  readonly locale: string;
  readonly formatLocale: string;
}

export const ENTRY_CONTEXT = new InjectionToken<EntryContext>('ENTRY_CONTEXT');

export function resolveEntryContext(doc: Document, win: Window): EntryContext {
  const isLocal = !!doc.querySelector('meta[name="meshrooms-source"][content="local"]');
  const url = new URL(win.location.href);
  let pathname = url.pathname;
  let hash = url.hash;
  let hashChanged = false;

  let accessTicket: string | null = null;
  let pairLink: string | null = null;
  const hostPins: Record<string, string> = {};
  const freshPins: Record<string, string> = {};
  const joinKeys: Record<string, string> = {};
  let createRoomHash = false;
  let desktopAppHash = false;
  let accountCallback: AccountCallback | null = null;
  const storage = sessionStore(win);

  if (hash.startsWith('#')) {
    const raw = hash.slice(1);
    if (raw === 'create-room') {
      createRoomHash = true;
    } else if (raw === 'desktop-app') {
      desktopAppHash = true;
    } else {
      const params = new URLSearchParams(raw);
      if (params.has('access')) {
        accessTicket = params.get('access');
        params.delete('access');
        hashChanged = true;
      }
      if (params.has('pair')) {
        pairLink = params.get('pair');
        params.delete('pair');
        hashChanged = true;
      }
      // The sign-in code is used once and leaves the address bar at once.
      if (params.has('account-state') || params.has('account-code') || params.has('account-error')) {
        const state = params.get('account-state'), code = params.get('account-code'), error = params.get('account-error');
        accountCallback = state && code ? { state, code } : { error: error || 'invalid_request' };
        params.delete('account-state');
        params.delete('account-code');
        params.delete('account-error');
        hashChanged = true;
      }
      // A link naming its secret or pin twice, or either in a shape no link carries, was altered: it is refused, never
      // read first-wins, last-wins or as no pin. The secret is dropped and the room pinned to REFUSED_PIN, which matches
      // no host, so this device trusts no roster it is given for the room until a link that is whole is opened.
      const keys = params.getAll('k'), pins = params.getAll('h');
      const altered = keys.length > 1 || pins.length > 1 || keys.some(k => !LINK_KEY.test(k)) || pins.some(h => !LINK_PIN.test(h));
      const roomMatch = ROOM_PATH.exec(pathname);
      if (keys.length || pins.length) {
        if (roomMatch) {
          const room = roomMatch[1];
          if (altered) hostPins[room] = REFUSED_PIN;
          else {
            if (keys[0]) joinKeys[room] = keys[0];
            if (pins[0]) hostPins[room] = freshPins[room] = pins[0];
          }
          // Kept for this tab, so a reload before *Ask to join* still has them (room-link-pref.ts).
          const k = Object.hasOwn(joinKeys, room) ? joinKeys[room] : undefined;
          const h = Object.hasOwn(hostPins, room) ? hostPins[room] : undefined;
          keepRoomLink(room, { ...(k ? { k } : {}), ...(h ? { h } : {}) }, storage);
        }
        params.delete('k');
        params.delete('h');
        hashChanged = true;
      }
      if (hashChanged) {
        const nextQuery = params.toString();
        hash = nextQuery ? `#${nextQuery}` : '';
      }
    }
  }

  // Opened again (a reload) without the link: what this tab kept of it, when still in the shapes a link carries.
  const reopened = ROOM_PATH.exec(pathname)?.[1];
  if (reopened && !Object.hasOwn(joinKeys, reopened) && !Object.hasOwn(hostPins, reopened)) {
    const kept = readRoomLink(reopened, storage);
    if (kept?.k !== undefined && LINK_KEY.test(kept.k)) joinKeys[reopened] = kept.k;
    if (kept?.h !== undefined && LINK_PIN.test(kept.h)) hostPins[reopened] = kept.h;
  }

  if (isLocal && pathname === '/') {
    pathname = '/rooms';
    hashChanged = true;
  }

  if (hashChanged && typeof win.history.replaceState === 'function') {
    win.history.replaceState(win.history.state, '', `${pathname}${url.search}${hash}`);
  }

  const navLangs = win.navigator.languages.length
    ? win.navigator.languages
    : [win.navigator.language || 'en'];
  const offered = typeof MR_LOCALES !== 'undefined' ? MR_LOCALES : ['en', 'pt-BR'];
  const locale = resolveLocale(offered, readLocalePref(), navLangs);
  const formatLocale = resolveFormatLocale(locale, navLangs);

  doc.documentElement.lang = locale;
  doc.documentElement.dir = isRtlLocale(locale) ? 'rtl' : 'ltr';

  return {
    isLocal,
    accessTicket,
    pairLink,
    hostPins,
    freshPins,
    joinKeys,
    createRoomHash,
    desktopAppHash,
    accountCallback,
    locale,
    formatLocale,
  };
}
