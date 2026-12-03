import { Service } from '@angular/core';
import { STORAGE_KEYS } from './storage-names';

/**
 * The BentoKit Account sign-in this tab started (docs/flows/bentokit-account.md): its `state`, kept for the tab's
 * session only, so a return from the identity service that this tab didn't start is never finished here.
 */
@Service()
export class AccountSignInStore {
  remember(state: string): void {
    try {
      sessionStorage.setItem(STORAGE_KEYS.accountPending, state);
    } catch {
      // Storage may be unavailable: the return is then refused as one this tab didn't start.
    }
  }

  /** The state this tab started, if any, forgotten as it is read: a sign-in is finished once. */
  take(): string | null {
    try {
      const state = sessionStorage.getItem(STORAGE_KEYS.accountPending);
      sessionStorage.removeItem(STORAGE_KEYS.accountPending);
      return state;
    } catch {
      return null;
    }
  }
}
