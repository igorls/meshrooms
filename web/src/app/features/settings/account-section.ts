import { Component, ElementRef, afterRenderEffect, computed, inject, output, signal } from '@angular/core';
import {
  VAULT_MAX_SLOTS,
  VAULT_MIN_PASSPHRASE_LENGTH,
  VaultError,
  assertPasskeyPrf,
  createPasskeyForVault,
  generateAccountDelegationKey,
  generatePrfSalt,
  generateVaultMasterKey,
  isPasskeySupported,
  sealVault,
  unsealVault,
  unwrapVmkWithPassphrase,
  unwrapVmkWithPrf,
  wrapVmkWithPassphrase,
  wrapVmkWithPrf,
  zeroizeAdkPrivateJwk,
  zeroizeBytes,
  type EncryptedVaultBlob,
  type PasskeyPrfVaultSlot,
  type PassphraseVaultSlot,
  type VaultSlot,
} from '@domain/browser/account-vault';
import { ENTRY_CONTEXT, type AccountCallback } from '../../boot/entry-context';
import { DATA_PLANE, type AccountApi, type RecentRoom } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomOrderStore } from '../../state/prefs/room-order';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { SettingsHeader } from './settings-header';

/** Who is signed in, as the identity service said once: kept on this device only, never by the room service. */
const LABEL_PREF = 'account-label';
/** Public ADK of the vault last created or unlocked on this browser, so we know whether this device has synced it. */
const UNLOCKED_ADK_PREF = 'account-vault-adk';
/** Each return from the identity service is handled once, however often this section is shown on the page. */
const handledCallbacks = new WeakSet<AccountCallback>();

type Outcome = 'signed-in' | 'recovered' | 'cancelled' | 'failed' | 'other-tab';
type VaultMode = 'idle' | 'setup' | 'unlock' | 'change-passphrase' | 'add-passkey';

/**
 * Account & Sync in the hosted site's Settings dialog (docs/flows/bentokit-account.md).
 * Signing in keeps this person's room creation with their account, and enabling cross-device sync creates a zero-trust
 * client-encrypted identity vault so any new phone or browser can unlock and join all synced rooms automatically.
 */
@Component({
  selector: 'mr-account-section',
  imports: [SettingsHeader, Button, Icon, Notice],
  templateUrl: './account-section.html',
  styleUrl: './account-section.css',
})
export class AccountSection {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly plane = inject(DATA_PLANE);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  private readonly prefs = inject(PrefsStore);
  private readonly roomOrder = inject(RoomOrderStore);
  private readonly rooms = inject(RoomsStore);
  private readonly pending = inject(AccountSignInStore);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);

  /** This device may create rooms now when it couldn't before (a sign-in brought its person's access back). */
  readonly accessChanged = output();
  readonly closeRequested = output();
  /** Rooms were unlocked and synced from the Account Vault on this device. */
  readonly roomsSynced = output<readonly RecentRoom[]>();

  protected readonly text = this.copy.select('home');
  protected readonly linked = signal<boolean | undefined>(undefined);
  protected readonly hasVault = signal(false);
  protected readonly vaultVersion = signal(0);
  protected readonly busy = signal(false);
  protected readonly outcome = signal<Outcome | undefined>(undefined);
  protected readonly error = signal('');
  protected readonly vaultNotice = signal<{ message: string; fallback?: boolean } | null>(null);
  protected readonly vaultMode = signal<VaultMode>('idle');
  protected readonly passkeyAvailable = isPasskeySupported();
  protected readonly usePasskey = signal(isPasskeySupported());
  protected readonly passphrase = signal('');
  protected readonly confirmPassphrase = signal('');
  protected readonly currentPassphrase = signal('');
  protected readonly cachedVault = signal<EncryptedVaultBlob | null>(null);
  private readonly label = signal<string | undefined>(this.storedLabel());
  private readonly unlockedAdk = signal<string | undefined>(this.storedUnlockedAdk());

  protected readonly vaultCapable = computed(() => {
    const account = this.plane.account;
    return Boolean(account && 'vaultGet' in account && account.vaultGet !== undefined && 'vaultPut' in account && account.vaultPut !== undefined);
  });

  protected readonly hasPasskeySlot = computed(() => {
    const blob = this.cachedVault();
    return Boolean(blob?.slots.some(s => s.kind === 'passkey-prf'));
  });

  protected readonly vaultUnlockedHere = computed(() => {
    if (!this.hasVault()) return false;
    const blob = this.cachedVault();
    if (!blob) return false;
    return this.unlockedAdk() === blob.adkPublicKey;
  });

  protected readonly signedInLine = computed(() => {
    const t = this.text(), who = this.label();
    return who ? this.copy.format(t.accountSignedInAs, { who }) : t.accountSignedIn;
  });

  protected readonly accountDisplayName = computed(() => this.label() ?? this.text().accountHeading);

  protected readonly accountInitials = computed(() => {
    const raw = (this.label() ?? '').trim();
    if (!raw) return 'B';
    const local = raw.split('@')[0] ?? raw;
    const [first, second] = local.split(/[._\s-]+/).filter(Boolean);
    if (first && second) return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
    return local.slice(0, 2).toUpperCase();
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
    afterRenderEffect({
      read: () => {
        if (this.vaultMode() !== 'unlock') return;
        const form = this.host.nativeElement.querySelector<HTMLElement>('[data-vault-unlock-form]');
        const scrollable = form as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void } | null;
        scrollable?.scrollIntoView?.({ block: 'nearest' });
      },
    });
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
    this.vaultNotice.set(null);
    this.outcome.set(undefined);
    try {
      await account.signOut();
      this.prefs.writeLocalPref(LABEL_PREF, undefined);
      this.prefs.writeLocalPref(UNLOCKED_ADK_PREF, undefined);
      this.label.set(undefined);
      this.unlockedAdk.set(undefined);
      this.linked.set(false);
      this.hasVault.set(false);
      this.vaultVersion.set(0);
      this.cachedVault.set(null);
      this.vaultMode.set('idle');
      this.clearPassphraseFields();
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected openVaultMode(mode: VaultMode): void {
    this.error.set('');
    this.vaultNotice.set(null);
    this.clearPassphraseFields();
    this.vaultMode.set(mode);
    if (mode === 'unlock' && !this.cachedVault() && this.plane.account?.vaultGet) {
      void this.prefetchVault(this.plane.account);
    }
  }

  protected cancelVaultMode(): void {
    this.error.set('');
    this.clearPassphraseFields();
    this.vaultMode.set('idle');
  }

  protected onPassphraseInput(event: Event): void {
    this.passphrase.set((event.target as HTMLInputElement).value);
  }

  protected onConfirmPassphraseInput(event: Event): void {
    this.confirmPassphrase.set((event.target as HTMLInputElement).value);
  }

  protected onCurrentPassphraseInput(event: Event): void {
    this.currentPassphrase.set((event.target as HTMLInputElement).value);
  }

  protected onUsePasskeyChange(event: Event): void {
    this.usePasskey.set((event.target as HTMLInputElement).checked);
  }

  /**
   * Enables cross-device sync on this device:
   * - Requires a recovery passphrase (confirmed) so losing a Passkey never locks out the user.
   * - Optionally adds a Passkey PRF slot when checked & supported.
   * - Generates an Account Delegation Key (ADK), seals the vault with current rooms, uploads it,
   *   and automatically registers `adkPublicKey` in all currently joined rooms in the background.
   */
  protected async setupVault(): Promise<void> {
    const account = this.plane.account;
    if (!account?.vaultPut || this.busy()) return;
    const t = this.text();
    const pass = this.passphrase();
    const confirm = this.confirmPassphrase();
    if (pass.length < VAULT_MIN_PASSPHRASE_LENGTH) {
      this.error.set(t.accountSyncPassphraseShort);
      return;
    }
    if (pass !== confirm) {
      this.error.set(t.accountSyncPassphraseMismatch);
      return;
    }
    this.busy.set(true);
    this.error.set('');
    this.vaultNotice.set(null);
    let vmk: Uint8Array | undefined;
    let adkPrivateJwk: JsonWebKey | undefined;
    try {
      const generated = await generateAccountDelegationKey();
      adkPrivateJwk = generated.adkPrivateJwk;
      const adkPublicKey = generated.adkPublicKey;
      vmk = generateVaultMasterKey();
      const slots: VaultSlot[] = [];
      let passkeyFellBack = false;
      if (this.usePasskey() && this.passkeyAvailable) {
        try {
          const prfSalt = generatePrfSalt();
          const created = await createPasskeyForVault(this.label() ?? '', prfSalt);
          if (created.supported) {
            try {
              slots.push(await wrapVmkWithPrf(vmk, created.prfOutput, {
                credentialId: created.credentialId,
                prfSalt,
              }));
            } finally {
              zeroizeBytes(created.prfOutput);
            }
          } else {
            passkeyFellBack = true;
          }
        } catch {
          passkeyFellBack = true;
        }
      }
      slots.push(await wrapVmkWithPassphrase(vmk, pass));
      const currentRooms = this.rooms.recent();
      const blob = await sealVault(
        {
          v: 1,
          adkPublicKey,
          adkPrivateJwk,
          rooms: currentRooms.map(r => ({ id: r.id, title: r.title })),
          roomOrder: this.roomOrder.prefs(),
        },
        vmk,
        slots,
        1,
      );
      const saved = await account.vaultPut(0, blob);
      // Automatically register `adkPublicKey` in all currently joined rooms before reporting completion so
      // closing this device right away still leaves its ADK published in the room rosters.
      if (account.registerAdkInRooms && currentRooms.length > 0) {
        try {
          await account.registerAdkInRooms(currentRooms.map(r => r.id), adkPublicKey);
        } catch {
          // Best-effort per-room registration; vault is already saved.
        }
      }
      this.hasVault.set(true);
      this.vaultVersion.set(saved.version);
      this.cachedVault.set({ ...blob, version: saved.version, updatedAt: saved.updatedAt });
      this.prefs.writeLocalPref(UNLOCKED_ADK_PREF, adkPublicKey);
      this.unlockedAdk.set(adkPublicKey);
      this.vaultMode.set('idle');
      this.clearPassphraseFields();
      this.vaultNotice.set(passkeyFellBack ? { message: t.accountSyncPasskeyFallback, fallback: true } : { message: t.accountSyncDone });
    } catch (err) {
      this.error.set(this.vaultErrorMessage(err));
    } finally {
      zeroizeAdkPrivateJwk(adkPrivateJwk);
      zeroizeBytes(vmk);
      this.busy.set(false);
    }
  }

  /** Unlocks the encrypted vault with a Passkey PRF slot and syncs all rooms to this device. */
  protected async unlockWithPasskey(): Promise<void> {
    const account = this.plane.account;
    if (!account?.vaultGet || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.vaultNotice.set(null);
    let vmk: Uint8Array | undefined;
    try {
      const blob = await account.vaultGet();
      if (!blob) {
        this.hasVault.set(false);
        this.vaultMode.set('idle');
        return;
      }
      this.cachedVault.set(blob);
      const prfSlots = blob.slots.filter((s): s is PasskeyPrfVaultSlot => s.kind === 'passkey-prf');
      if (prfSlots.length === 0) throw new VaultError('prf-failed', 'No Passkey slot found.');
      const asserted = await assertPasskeyPrf(prfSlots.map(s => ({ credentialId: s.credentialId, prfSalt: s.prfSalt })));
      try {
        const matched = prfSlots.find(s => s.credentialId === asserted.credentialId) ?? prfSlots[0];
        vmk = await unwrapVmkWithPrf(matched, asserted.prfOutput);
      } finally {
        zeroizeBytes(asserted.prfOutput);
      }
      await this.finishUnlockAndSync(account, blob, vmk);
    } catch (err) {
      this.error.set(this.vaultErrorMessage(err));
    } finally {
      zeroizeBytes(vmk);
      this.busy.set(false);
    }
  }

  /** Unlocks the encrypted vault with the recovery passphrase and syncs all rooms to this device. */
  protected async unlockWithPassphrase(): Promise<void> {
    const account = this.plane.account;
    if (!account?.vaultGet || this.busy()) return;
    const pass = this.passphrase();
    if (!pass) {
      this.error.set(this.text().accountSyncPassphraseWrong);
      return;
    }
    this.busy.set(true);
    this.error.set('');
    this.vaultNotice.set(null);
    let vmk: Uint8Array | undefined;
    try {
      const blob = await account.vaultGet();
      if (!blob) {
        this.hasVault.set(false);
        this.vaultMode.set('idle');
        return;
      }
      this.cachedVault.set(blob);
      vmk = await this.unwrapPassphraseFromBlob(blob, pass);
      await this.finishUnlockAndSync(account, blob, vmk);
    } catch (err) {
      this.error.set(this.vaultErrorMessage(err));
    } finally {
      zeroizeBytes(vmk);
      this.busy.set(false);
    }
  }

  /** Adds a new Passkey PRF unlock slot to an existing vault after verifying the recovery passphrase. */
  protected async addPasskeySlot(): Promise<void> {
    const account = this.plane.account;
    if (!account?.vaultGet || !account.vaultPut || this.busy()) return;
    const t = this.text();
    const pass = this.currentPassphrase();
    if (!pass) {
      this.error.set(t.accountSyncPassphraseWrong);
      return;
    }
    this.busy.set(true);
    this.error.set('');
    this.vaultNotice.set(null);
    let vmk: Uint8Array | undefined;
    try {
      const blob = await account.vaultGet();
      if (!blob) return;
      vmk = await this.unwrapPassphraseFromBlob(blob, pass);
      const prfSalt = generatePrfSalt();
      const created = await createPasskeyForVault(this.label() ?? '', prfSalt);
      if (!created.supported) {
        this.vaultNotice.set({ message: t.accountSyncPasskeyFallback, fallback: true });
        this.vaultMode.set('idle');
        this.clearPassphraseFields();
        return;
      }
      let newSlot: PasskeyPrfVaultSlot;
      try {
        newSlot = await wrapVmkWithPrf(vmk, created.prfOutput, {
          credentialId: created.credentialId,
          prfSalt,
        });
      } finally {
        zeroizeBytes(created.prfOutput);
      }
      const passphraseSlots = blob.slots.filter(s => s.kind === 'passphrase');
      const existingPasskeys = blob.slots.filter(
        s => s.kind === 'passkey-prf' && s.credentialId !== newSlot.credentialId,
      );
      const maxPasskeys = Math.max(1, VAULT_MAX_SLOTS - passphraseSlots.length);
      const nextSlots: VaultSlot[] = [
        newSlot,
        ...existingPasskeys.slice(0, maxPasskeys - 1),
        ...passphraseSlots,
      ];
      const updated: EncryptedVaultBlob = { ...blob, slots: nextSlots };
      const saved = await account.vaultPut(blob.version, updated);
      this.vaultVersion.set(saved.version);
      this.cachedVault.set({ ...updated, version: saved.version, updatedAt: saved.updatedAt });
      this.vaultMode.set('idle');
      this.clearPassphraseFields();
      this.vaultNotice.set({ message: t.accountSyncPasskeyAdded });
    } catch (err) {
      this.error.set(this.vaultErrorMessage(err));
    } finally {
      zeroizeBytes(vmk);
      this.busy.set(false);
    }
  }

  /** Rotates the recovery passphrase slot while preserving any existing Passkey PRF slots. */
  protected async changePassphrase(): Promise<void> {
    const account = this.plane.account;
    if (!account?.vaultGet || !account.vaultPut || this.busy()) return;
    const t = this.text();
    const current = this.currentPassphrase();
    const next = this.passphrase();
    const confirm = this.confirmPassphrase();
    if (next.length < VAULT_MIN_PASSPHRASE_LENGTH) {
      this.error.set(t.accountSyncPassphraseShort);
      return;
    }
    if (next !== confirm) {
      this.error.set(t.accountSyncPassphraseMismatch);
      return;
    }
    this.busy.set(true);
    this.error.set('');
    this.vaultNotice.set(null);
    let vmk: Uint8Array | undefined;
    try {
      const blob = await account.vaultGet();
      if (!blob) return;
      vmk = await this.unwrapPassphraseFromBlob(blob, current);
      const newPassSlot = await wrapVmkWithPassphrase(vmk, next);
      const nextSlots: VaultSlot[] = [
        ...blob.slots.filter(s => s.kind !== 'passphrase'),
        newPassSlot,
      ];
      const updated: EncryptedVaultBlob = { ...blob, slots: nextSlots };
      const saved = await account.vaultPut(blob.version, updated);
      this.vaultVersion.set(saved.version);
      this.cachedVault.set({ ...updated, version: saved.version, updatedAt: saved.updatedAt });
      this.vaultMode.set('idle');
      this.clearPassphraseFields();
      this.vaultNotice.set({ message: t.accountSyncPassphraseUpdated });
    } catch (err) {
      this.error.set(this.vaultErrorMessage(err));
    } finally {
      zeroizeBytes(vmk);
      this.busy.set(false);
    }
  }

  private async finishUnlockAndSync(account: AccountApi, blob: EncryptedVaultBlob, vmk: Uint8Array): Promise<void> {
    const payload = await unsealVault(blob, vmk);
    try {
      const mergedOrder = this.roomOrder.applyFromVault(payload.roomOrder);
      if (account.vaultPut && mergedOrder.updatedAt > (payload.roomOrder?.updatedAt ?? 0)) {
        try {
          const nextBlob = await sealVault(
            { ...payload, roomOrder: mergedOrder },
            vmk,
            blob.slots,
            blob.version + 1,
          );
          const saved = await account.vaultPut(blob.version, nextBlob);
          this.vaultVersion.set(saved.version);
          this.cachedVault.set({ ...nextBlob, version: saved.version, updatedAt: saved.updatedAt });
        } catch {
          // Best-effort room order writeback; local order is already preserved.
        }
      }
      let restoredCount = payload.rooms.length;
      if (account.syncRoomsFromVault) {
        const result = await account.syncRoomsFromVault(payload);
        this.rooms.applyRecent(result.synced);
        this.roomsSynced.emit(result.synced);
        restoredCount = result.synced.length;
      }
      this.vaultNotice.set({
        message: this.copy.format(this.text().accountSyncRoomsRestored, { count: String(restoredCount) }),
      });
      this.prefs.writeLocalPref(UNLOCKED_ADK_PREF, blob.adkPublicKey);
      this.unlockedAdk.set(blob.adkPublicKey);
      this.vaultMode.set('idle');
      this.clearPassphraseFields();
    } finally {
      zeroizeAdkPrivateJwk(payload.adkPrivateJwk);
    }
  }

  private async unwrapPassphraseFromBlob(blob: EncryptedVaultBlob, passphrase: string): Promise<Uint8Array> {
    const passSlots = blob.slots.filter((s): s is PassphraseVaultSlot => s.kind === 'passphrase');
    if (passSlots.length === 0) throw new VaultError('corrupt-vault', 'No passphrase slot in vault.');
    let lastError: unknown;
    for (const slot of passSlots) {
      try {
        return await unwrapVmkWithPassphrase(slot, passphrase);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  private async prefetchVault(account: AccountApi): Promise<void> {
    if (!account.vaultGet) return;
    try {
      const blob = await account.vaultGet();
      this.cachedVault.set(blob);
    } catch {
      // Ignore prefetch errors; explicit unlock will surface any error.
    }
  }

  private async load(): Promise<void> {
    const account = this.plane.account;
    if (!account) return;
    const callback = this.entry?.accountCallback;
    let justSignedIn = false;
    if (callback && !handledCallbacks.has(callback)) {
      handledCallbacks.add(callback);
      justSignedIn = await this.finish(account, callback);
    }
    try {
      const status = await account.status();
      this.linked.set(status.linked);
      this.hasVault.set(status.hasVault === true);
      this.vaultVersion.set(status.vaultVersion ?? 0);
      if (!status.linked && this.label()) {
        this.prefs.writeLocalPref(LABEL_PREF, undefined);
        this.label.set(undefined);
      }
      if (status.linked && status.hasVault && account.vaultGet) {
        await this.prefetchVault(account);
        // On a device that just finished OIDC sign-in and has not unlocked this vault yet, open unlock immediately.
        if (justSignedIn && !this.vaultUnlockedHere()) {
          this.vaultMode.set('unlock');
        }
      }
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    }
  }

  private async finish(account: AccountApi, callback: AccountCallback): Promise<boolean> {
    const pending = this.pending.take();
    if ('error' in callback) {
      this.outcome.set(callback.error === 'access_denied' ? 'cancelled' : 'failed');
      return false;
    }
    // A return this tab never started (a link someone sent): nothing is finished, and the code is dropped.
    if (pending !== callback.state) {
      this.outcome.set('other-tab');
      return false;
    }
    this.busy.set(true);
    try {
      const done = await account.complete(callback.state, callback.code);
      const who = done.email ?? done.name;
      this.prefs.writeLocalPref(LABEL_PREF, who);
      this.label.set(who);
      this.outcome.set(done.recovered ? 'recovered' : 'signed-in');
      if (done.recovered) this.accessChanged.emit();
      return done.linked;
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  private clearPassphraseFields(): void {
    this.passphrase.set('');
    this.confirmPassphrase.set('');
    this.currentPassphrase.set('');
  }

  private vaultErrorMessage(err: unknown): string {
    if (err instanceof VaultError && err.code === 'wrong-passphrase') {
      return this.text().accountSyncPassphraseWrong;
    }
    if (
      (err instanceof VaultError && (err.code === 'prf-failed' || err.code === 'prf-unsupported')) ||
      (err instanceof DOMException && err.name === 'NotAllowedError')
    ) {
      return this.text().accountSyncPasskeyNotFound;
    }
    return this.errorCopy.messageFor(err);
  }

  private storedLabel(): string | undefined {
    const value = this.prefs.readLocalPref(LABEL_PREF);
    return typeof value === 'string' && value ? value : undefined;
  }

  private storedUnlockedAdk(): string | undefined {
    const value = this.prefs.readLocalPref(UNLOCKED_ADK_PREF);
    return typeof value === 'string' && value ? value : undefined;
  }
}
