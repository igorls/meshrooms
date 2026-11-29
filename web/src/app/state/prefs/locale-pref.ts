import { STORAGE_KEYS } from './storage-names';

export function readLocalePref(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.locale);
  } catch {
    return null;
  }
}

export function writeLocalePref(locale: string | null): void {
  try {
    if (locale === null) {
      localStorage.removeItem(STORAGE_KEYS.locale);
    } else {
      localStorage.setItem(STORAGE_KEYS.locale, locale);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function resolveLocale(
  offered: readonly string[],
  stored: string | null | undefined,
  navigatorLanguages: readonly string[]
): string {
  const byLower = new Map(offered.map(l => [l.toLowerCase(), l]));
  const byBase = new Map<string, string>();
  for (const loc of offered) {
    const base = loc.toLowerCase().split('-')[0];
    if (!byBase.has(base)) byBase.set(base, loc);
  }

  const matchOne = (tag: string | null | undefined): string | undefined => {
    if (!tag) return undefined;
    const norm = tag.trim().toLowerCase();
    if (!norm) return undefined;
    const exact = byLower.get(norm);
    if (exact) return exact;
    const base = norm.split('-')[0];
    return byBase.get(base);
  };

  if (stored) {
    const matched = matchOne(stored);
    if (matched) return matched;
  }

  for (const candidate of navigatorLanguages) {
    const matched = matchOne(candidate);
    if (matched) return matched;
  }

  return offered[0] ?? 'en';
}

export function resolveFormatLocale(
  uiLocale: string,
  navigatorLanguages: readonly string[]
): string {
  const uiBase = uiLocale.toLowerCase().split('-')[0];
  for (const lang of navigatorLanguages) {
    if (lang.toLowerCase().split('-')[0] === uiBase) {
      return lang;
    }
  }
  return uiLocale;
}
