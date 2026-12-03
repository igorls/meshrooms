import { Component, computed, inject, output, signal } from '@angular/core';
import { ENTRY_CONTEXT, type AccountCallback } from '../../boot/entry-context';
import { DATA_PLANE, type AccountApi } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { Button } from '../../ui/button/button';
import { Notice } from '../../ui/notice/notice';

/** Who is signed in, as the identity service said once: kept on this device only, never by the room service. */
const LABEL_PREF = 'account-label';
/** Each return from the identity service is handled once, however often this section is shown on the page. */
const handledCallbacks = new WeakSet<AccountCallback>();

type Outcome = 'signed-in' | 'recovered' | 'cancelled' | 'failed' | 'other-tab';

/**
 * Signing in with the BentoKit Account (docs/flows/bentokit-account.md): the hosted site's section on the rooms page.
 * Signing in keeps this person's room creation with their account, so a new browser gets it back by signing in.
 */
@Component({
  selector: 'mr-account-section',
  imports: [Button, Notice],
  templateUrl: './account-section.html',
  styleUrl: './account-section.css',
})
export class AccountSection {
  private readonly plane = inject(DATA_PLANE);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly prefs = inject(PrefsStore);
  private readonly pending = inject(AccountSignInStore);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);

  /** This device may create rooms now when it couldn't before (a sign-in brought its person's access back). */
  readonly accessChanged = output();

  protected readonly text = this.copy.select('home');
  protected readonly linked = signal<boolean | undefined>(undefined);
  protected readonly busy = signal(false);
  protected readonly outcome = signal<Outcome | undefined>(undefined);
  protected readonly error = signal('');
  private readonly label = signal<string | undefined>(this.storedLabel());

  protected readonly signedInLine = computed(() => {
    const t = this.text(), who = this.label();
    return who ? this.copy.format(t.accountSignedInAs, { who }) : t.accountSignedIn;
  });

  protected readonly outcomeLine = computed(() => {
    const t = this.text();
    switch (this.outcome()) {
      case 'recovered': return t.accountRecovered;
      case 'cancelled': return t.accountCancelled;
      case 'failed': return t.accountFailed;
      case 'other-tab': return t.accountOtherTab;
      default: return '';
    }
  });

  constructor() {
    void this.load();
  }

  protected async signIn(): Promise<void> {
    const account = this.plane.account;
    if (!account || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.outcome.set(undefined);
    try {
      const url = await account.login();
      const state = new URL(url).searchParams.get('state');
      if (state) this.pending.remember(state);
      window.location.assign(url);
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
      this.busy.set(false);
    }
  }

  protected async signOut(): Promise<void> {
    const account = this.plane.account;
    if (!account || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.outcome.set(undefined);
    try {
      await account.signOut();
      this.prefs.writeLocalPref(LABEL_PREF, undefined);
      this.label.set(undefined);
      this.linked.set(false);
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    } finally {
      this.busy.set(false);
    }
  }

  private async load(): Promise<void> {
    const account = this.plane.account;
    if (!account) return;
    const callback = this.entry?.accountCallback;
    if (callback && !handledCallbacks.has(callback)) {
      handledCallbacks.add(callback);
      await this.finish(account, callback);
    }
    try {
      const { linked } = await account.status();
      this.linked.set(linked);
      if (!linked && this.label()) {
        this.prefs.writeLocalPref(LABEL_PREF, undefined);
        this.label.set(undefined);
      }
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    }
  }

  private async finish(account: AccountApi, callback: AccountCallback): Promise<void> {
    const pending = this.pending.take();
    if ('error' in callback) {
      this.outcome.set(callback.error === 'access_denied' ? 'cancelled' : 'failed');
      return;
    }
    // A return this tab never started (a link someone sent): nothing is finished, and the code is dropped.
    if (pending !== callback.state) {
      this.outcome.set('other-tab');
      return;
    }
    this.busy.set(true);
    try {
      const done = await account.complete(callback.state, callback.code);
      const who = done.email ?? done.name;
      this.prefs.writeLocalPref(LABEL_PREF, who);
      this.label.set(who);
      this.outcome.set(done.recovered ? 'recovered' : 'signed-in');
      if (done.recovered) this.accessChanged.emit();
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    } finally {
      this.busy.set(false);
    }
  }

  private storedLabel(): string | undefined {
    const value = this.prefs.readLocalPref(LABEL_PREF);
    return typeof value === 'string' && value ? value : undefined;
  }
}
