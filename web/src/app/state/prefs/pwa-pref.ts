import type { Provider } from '@angular/core';
import { PWA_PERSISTENCE } from '../../platform/pwa.service';
import { STORAGE_KEYS } from './storage-names';

export function readPwaInstallDismissed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.pwaInstallDismissed) === '1';
  } catch {
    return false;
  }
}

export function writePwaInstallDismissed(dismissed: boolean): void {
  try {
    if (dismissed) {
      localStorage.setItem(STORAGE_KEYS.pwaInstallDismissed, '1');
    } else {
      localStorage.removeItem(STORAGE_KEYS.pwaInstallDismissed);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function providePwaPersistence(): Provider {
  return {
    provide: PWA_PERSISTENCE,
    useValue: {
      readDismissed: readPwaInstallDismissed,
      writeDismissed: writePwaInstallDismissed,
    },
  };
}
