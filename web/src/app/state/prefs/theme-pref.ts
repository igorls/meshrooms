import type { Provider } from '@angular/core';
import { THEME_PERSISTENCE, type ThemeChoice } from '../../platform/theme-store';
import { STORAGE_KEYS } from './storage-names';

export function readThemePref(): ThemeChoice {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.theme);
    if (raw === 'light' || raw === 'dark') return raw;
    return 'system';
  } catch {
    return 'system';
  }
}

export function writeThemePref(choice: ThemeChoice): void {
  try {
    if (choice === 'system') {
      localStorage.removeItem(STORAGE_KEYS.theme);
    } else {
      localStorage.setItem(STORAGE_KEYS.theme, choice);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function provideThemePersistence(): Provider {
  return {
    provide: THEME_PERSISTENCE,
    useValue: {
      read: readThemePref,
      write: writeThemePref,
    },
  };
}
