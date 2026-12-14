import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import {
  VAULT_MIN_PBKDF2_ITERATIONS,
  generateAccountDelegationKey,
  generateVaultMasterKey,
  sealVault,
  wrapVmkWithPassphrase,
  type EncryptedVaultBlob,
  type VaultPayload,
} from '@domain/browser/account-vault';
import { vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { ENTRY_CONTEXT, type AccountCallback, type EntryContext } from '../../boot/entry-context';
import { DATA_PLANE, type AccountApi, type DataPlane, type RecentRoom } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { AccountSection } from './account-section';

type Calls = {
  complete: [string, string][];
  signOut: number;
  vaultPut: { expectedVersion: number; blob: EncryptedVaultBlob }[];
  registerAdk: { roomIds: readonly string[]; adkPublicKey: string }[];
  syncRooms: VaultPayload[];
};

function fakeAccount(
  linked: boolean,
  recovered = false,
  initialVault: EncryptedVaultBlob | null = null,
): { api: AccountApi; calls: Calls; state: { linked: boolean; vault: EncryptedVaultBlob | null } } {
  const calls: Calls = { complete: [], signOut: 0, vaultPut: [], registerAdk: [], syncRooms: [] };
  const state = { linked, vault: initialVault };
  const api: AccountApi = {
    login: async () => 'http://127.0.0.1:9700/auth?state=s1',
    complete: async (s, code) => {
      calls.complete.push([s, code]);
      state.linked = true;
      return { linked: true, recovered, email: 'leo@example.test' };
    },
    status: async () => ({
      linked: state.linked,
      ...(state.vault ? { hasVault: true, vaultVersion: state.vault.version } : {}),
    }),
    signOut: async () => {
      calls.signOut++;
      state.linked = false;
    },
    vaultGet: async () => state.vault,
    vaultPut: async (expectedVersion, blob) => {
      calls.vaultPut.push({ expectedVersion, blob });
      const next = expectedVersion + 1;
      state.vault = { ...blob, version: next };
      return { version: next, updatedAt: Date.now() };
    },
    registerAdkInRooms: async (roomIds, adkPublicKey) => {
      calls.registerAdk.push({ roomIds, adkPublicKey });
      return { registered: roomIds.length, failed: 0 };
    },
    syncRoomsFromVault: async payload => {
      calls.syncRooms.push({ ...payload, adkPrivateJwk: { ...payload.adkPrivateJwk } });
      const synced: RecentRoom[] = payload.rooms.map(r => ({ id: r.id, title: r.title ?? 'Room' }));
      return { synced, certified: synced.length };
    },
  };
  return { api, calls, state };
}

function plane(account: AccountApi): DataPlane {
  return {
    isLocal: false,
    label: 'Meshrooms',
    start: async () => ({ deviceId: 'dev-home', recent: [], name: 'Ada' }),
    health: async () => ({ accountSignIn: true }),
    roomInfo: async () => ({ title: 'Alpha' }),
    roomOrigin: () => 'http://localhost',
    open: async () => undefined,
    close: async () => undefined,
    leave: () => undefined,
    forget: async () => [],
    setView: () => undefined,
    page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: async () => ({}),
    session: async () => undefined as never,
    avatars: { acquire: () => '', release: () => undefined },
    livePort: async () => new MessageChannel().port1,
    setVisibility: () => undefined,
    events: () => () => undefined,
    account,
  };
}

async function waitFor(predicate: () => boolean, detect: () => void, timeoutMs = 5000): Promise<void> {
  await vi.waitFor(
    () => {
      detect();
      expect(predicate()).toBe(true);
    },
    { timeout: timeoutMs, interval: 20 },
  );
}

async function render(
  account: AccountApi,
  accountCallback: AccountCallback | null,
  pendingState?: string,
  initialRooms: readonly RecentRoom[] = [],
) {
  const entry: EntryContext = {
    isLocal: false, accessTicket: null, pairLink: null, hostPins: {}, createRoomHash: false, desktopAppHash: false,
    accountCallback, locale: 'en', formatLocale: 'en',
  };
  TestBed.configureTestingModule({
    imports: [AccountSection],
    providers: [
      provideTranslation({ defaultLang: 'en', supportedLangs: ['en', 'pt-BR'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog, detectLanguage: false }),
      { provide: DATA_PLANE, useValue: plane(account) },
      { provide: ENTRY_CONTEXT, useValue: entry },
    ],
  });
  await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES]);
  // Whatever an earlier test left in this tab's session and on this device.
  TestBed.inject(PrefsStore).writeLocalPref('account-label', undefined);
  TestBed.inject(AccountSignInStore).take();
  if (pendingState) TestBed.inject(AccountSignInStore).remember(pendingState);
  if (initialRooms.length > 0) TestBed.inject(RoomsStore).applyRecent(initialRooms);
  const fixture = TestBed.createComponent(AccountSection);
  let changed = 0;
  const syncedBatches: (readonly RecentRoom[])[] = [];
  fixture.componentInstance.accessChanged.subscribe(() => changed++);
  fixture.componentInstance.roomsSynced.subscribe(list => syncedBatches.push(list));
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await Promise.resolve();
  }
  fixture.detectChanges();
  return { el: fixture.nativeElement as HTMLElement, fixture, changed: () => changed, syncedBatches };
}

describe('AccountSection', () => {
  it('finishes the sign-in this tab started and says room creation is back', async () => {
    const { api, calls } = fakeAccount(false, true);
    const { el, changed } = await render(api, { state: 's1', code: 'c1' }, 's1');
    expect(calls.complete).toEqual([['s1', 'c1']]);
    expect(changed()).toBe(1);
    expect(el.querySelector('[data-account-outcome]')?.textContent).toContain('can create rooms again');
    expect(el.querySelector('[data-account-signed-in]')?.textContent).toContain('leo@example.test');
    expect(el.querySelector('.mr-account__name')?.textContent).toBe('leo@example.test');
    expect(el.querySelector('.mr-account__status')?.textContent?.trim()).toBe('Signed in');
    expect(el.querySelector('[data-account-sign-out]')).not.toBeNull();
  });

  it('never finishes a return this tab did not start', async () => {
    const { api, calls } = fakeAccount(false);
    const { el, changed } = await render(api, { state: 'sent-by-someone', code: 'c1' });
    expect(calls.complete).toEqual([]);
    expect(changed()).toBe(0);
    expect(el.querySelector('[data-account-outcome]')?.textContent).toContain('started in another tab');
    expect(el.querySelector('[data-account-sign-in]')).not.toBeNull();
  });

  it('says a cancelled sign-in was cancelled', async () => {
    const { api, calls } = fakeAccount(false);
    const { el } = await render(api, { error: 'access_denied' }, 's1');
    expect(calls.complete).toEqual([]);
    expect(el.querySelector('[data-account-outcome]')?.textContent).toContain('cancelled');
  });

  it('signs out here', async () => {
    const { api, calls } = fakeAccount(true);
    const { el, fixture } = await render(api, null);
    expect(el.querySelector('[data-account-signed-in]')).not.toBeNull();
    (el.querySelector('[data-account-sign-out]') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(calls.signOut).toBe(1);
    expect(el.querySelector('[data-account-sign-in]')).not.toBeNull();
  });

  it('enables cross-device sync, requires matching recovery passphrase, uploads vault, and registers ADK in joined rooms', async () => {
    const { api, calls } = fakeAccount(true);
    const existingRooms: RecentRoom[] = [
      { id: '11111111-1111-4111-8111-111111111111', title: 'Design' },
      { id: '22222222-2222-4222-8222-222222222222', title: 'Ops' },
    ];
    const { el, fixture } = await render(api, null, undefined, existingRooms);

    (el.querySelector('[data-vault-enable]') as HTMLButtonElement).click();
    fixture.detectChanges();

    const passInput = el.querySelector('[data-vault-passphrase]') as HTMLInputElement;
    const confirmInput = el.querySelector('[data-vault-passphrase-confirm]') as HTMLInputElement;
    const submitBtn = el.querySelector('[data-vault-setup-submit]') as HTMLButtonElement;

    // Short passphrase is refused
    passInput.value = 'short';
    passInput.dispatchEvent(new Event('input'));
    confirmInput.value = 'short';
    confirmInput.dispatchEvent(new Event('input'));
    submitBtn.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-account-error]')?.textContent).toContain('at least 8 characters');
    expect(calls.vaultPut.length).toBe(0);

    // Mismatched confirmation is refused
    passInput.value = 'correct-horse-battery';
    passInput.dispatchEvent(new Event('input'));
    confirmInput.value = 'different-horse-battery';
    confirmInput.dispatchEvent(new Event('input'));
    submitBtn.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-account-error]')?.textContent).toContain('match');
    expect(calls.vaultPut.length).toBe(0);

    // Matching valid passphrase creates vault and registers ADK in background for joined rooms
    confirmInput.value = 'correct-horse-battery';
    confirmInput.dispatchEvent(new Event('input'));
    submitBtn.click();
    await waitFor(() => calls.vaultPut.length === 1 && calls.registerAdk.length === 1, () => fixture.detectChanges());

    expect(calls.vaultPut.length).toBe(1);
    expect(calls.vaultPut[0]!.expectedVersion).toBe(0);
    expect(calls.vaultPut[0]!.blob.slots.some(s => s.kind === 'passphrase')).toBe(true);
    expect(calls.registerAdk.length).toBe(1);
    expect(calls.registerAdk[0]!.roomIds).toEqual(existingRooms.map(r => r.id));
    expect(calls.registerAdk[0]!.adkPublicKey).toBe(calls.vaultPut[0]!.blob.adkPublicKey);
    expect(el.querySelector('[data-vault-enabled]')).not.toBeNull();
    expect(el.querySelector('.mr-account__status')?.textContent?.trim()).toBe('Synced');
    expect(el.querySelector('[data-vault-open-unlock]')?.textContent?.trim()).toBe('Unlock');
  }, 15_000);

  it('auto-opens vault unlock on a fresh device after OIDC sign-in and syncs rooms on valid passphrase', async () => {
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const vmk = generateVaultMasterKey();
    const slot = await wrapVmkWithPassphrase(vmk, 'my-vault-passphrase', { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
    const blob = await sealVault(
      {
        v: 1,
        adkPublicKey,
        adkPrivateJwk,
        rooms: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Synced Room' }],
      },
      vmk,
      [slot],
      1,
    );
    const { api, calls } = fakeAccount(false, false, blob);
    const { el, fixture, syncedBatches } = await render(api, { state: 's1', code: 'c1' }, 's1');

    // Fresh device with empty rooms automatically opens the unlock form
    expect(el.querySelector('[data-vault-unlock-form]')).not.toBeNull();
    expect(el.querySelector('.mr-account__status')?.textContent?.trim()).toBe('Unlock needed');

    const passInput = el.querySelector('[data-vault-unlock-passphrase-input]') as HTMLInputElement;
    const submitBtn = el.querySelector('[data-vault-unlock-submit]') as HTMLButtonElement;

    // Wrong passphrase shows friendly error
    passInput.value = 'wrong-passphrase';
    passInput.dispatchEvent(new Event('input'));
    submitBtn.click();
    await waitFor(() => Boolean(el.querySelector('[data-account-error]')), () => fixture.detectChanges());
    expect(el.querySelector('[data-account-error]')?.textContent).toContain('didn’t unlock');
    expect(calls.syncRooms.length).toBe(0);

    // Correct passphrase decrypts vault, syncs rooms, and emits roomsSynced
    passInput.value = 'my-vault-passphrase';
    passInput.dispatchEvent(new Event('input'));
    submitBtn.click();
    await waitFor(() => calls.syncRooms.length === 1, () => fixture.detectChanges());

    expect(calls.syncRooms.length).toBe(1);
    expect(syncedBatches.length).toBe(1);
    expect(el.querySelector('.mr-account__status')?.textContent?.trim()).toBe('Synced');
    expect(syncedBatches[0]).toEqual([{ id: '33333333-3333-4333-8333-333333333333', title: 'Synced Room' }]);
    expect(TestBed.inject(RoomsStore).recent()).toEqual([{ id: '33333333-3333-4333-8333-333333333333', title: 'Synced Room' }]);
  }, 15_000);

  it('rotates the recovery passphrase while preserving existing Passkey PRF slots', async () => {
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const vmk = generateVaultMasterKey();
    const passSlot = await wrapVmkWithPassphrase(vmk, 'old-passphrase-1', { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
    const fakePrfSlot = {
      kind: 'passkey-prf' as const,
      id: 'pk-1',
      credentialId: 'cred-1',
      prfSalt: 'aaaaaaaaaaaaaaaaaaaaaa',
      hkdfSalt: 'bbbbbbbbbbbbbbbbbbbbbb',
      iv: 'cccccccccccccccc',
      wrappedKey: 'dddddddddddddddddddddddddddddddddddddddddddd',
    };
    const blob = await sealVault(
      { v: 1, adkPublicKey, adkPrivateJwk, rooms: [] },
      vmk,
      [fakePrfSlot, passSlot],
      1,
    );
    const { api, calls } = fakeAccount(true, false, blob);
    const { el, fixture } = await render(api, null);

    (el.querySelector('[data-vault-open-change-passphrase]') as HTMLButtonElement).click();
    fixture.detectChanges();

    const curInput = el.querySelector('[data-vault-current-passphrase]') as HTMLInputElement;
    const newInput = el.querySelector('[data-vault-new-passphrase]') as HTMLInputElement;
    const confirmInput = el.querySelector('[data-vault-new-passphrase-confirm]') as HTMLInputElement;
    const submitBtn = el.querySelector('[data-vault-change-submit]') as HTMLButtonElement;

    curInput.value = 'old-passphrase-1';
    curInput.dispatchEvent(new Event('input'));
    newInput.value = 'brand-new-passphrase-2';
    newInput.dispatchEvent(new Event('input'));
    confirmInput.value = 'brand-new-passphrase-2';
    confirmInput.dispatchEvent(new Event('input'));
    submitBtn.click();

    await waitFor(() => calls.vaultPut.length === 1, () => fixture.detectChanges());
    expect(calls.vaultPut[0]!.expectedVersion).toBe(1);
    const savedSlots = calls.vaultPut[0]!.blob.slots;
    expect(savedSlots.some(s => s.kind === 'passkey-prf' && s.credentialId === 'cred-1')).toBe(true);
    expect(savedSlots.filter(s => s.kind === 'passphrase').length).toBe(1);
  }, 15_000);
});
