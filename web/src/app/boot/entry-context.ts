import { InjectionToken } from '@angular/core';
import { isRtlLocale } from '../platform/i18n/direction';
import { readLocalePref, resolveFormatLocale, resolveLocale } from '../state/prefs/locale-pref';

export interface EntryContext {
  readonly isLocal: boolean;
  readonly accessTicket: string | null;
  readonly pairLink: string | null;
  readonly hostPins: Readonly<Record<string, string>>;
  readonly createRoomHash: boolean;
  readonly desktopAppHash: boolean;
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
  let createRoomHash = false;
  let desktopAppHash = false;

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
      if (params.has('h')) {
        const pin = params.get('h');
        const roomMatch = /^\/r\/([a-f0-9-]{36})$/.exec(pathname);
        if (pin && roomMatch) {
          hostPins[roomMatch[1]] = pin;
        }
        params.delete('h');
        hashChanged = true;
      }
      if (hashChanged) {
        const nextQuery = params.toString();
        hash = nextQuery ? `#${nextQuery}` : '';
      }
    }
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
    createRoomHash,
    desktopAppHash,
    locale,
    formatLocale,
  };
}
