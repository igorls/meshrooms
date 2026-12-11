import { ApplicationRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import {
  VAULT_MIN_PBKDF2_ITERATIONS,
  generateAccountDelegationKey,
  generateVaultMasterKey,
  sealVault,
  wrapVmkWithPassphrase,
  type EncryptedVaultBlob,
} from '@domain/browser/account-vault';
import { vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { ENTRY_CONTEXT, type EntryContext } from '../../boot/entry-context';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { DATA_PLANE, type AccountApi, type DataPlane, type RecentRoom } from '../../data-plane/data-plane';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomsHome } from './rooms-home';

describe('RoomsHome', () => {
  it('boots cleanly and leads with the rooms; language and appearance are in Settings', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({
        deviceId: 'dev-home',
        recent: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Alpha', lastUsed: 1 }],
        name: 'Ada',
      }),
      health: async () => ({ inviteRequired: false }),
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
    };

    TestBed.configureTestingModule({
      imports: [RoomsHome],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES]);

    const fixture = TestBed.createComponent(RoomsHome);
    await fixture.whenStable();
    await Promise.resolve();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Your rooms');
    expect(el.textContent).toContain('Alpha');
    expect(el.querySelector('mr-recent-rooms')).toBeTruthy();
    expect(el.querySelector('.mr-home__top-actions [data-connect-phone]')?.textContent).toContain('Connect your phone');
    expect(el.querySelector('.mr-self-card [data-connect-phone]')).toBeTruthy();
    expect(el.querySelector('mr-locale-picker')).toBeNull();
    expect(el.querySelector('mr-theme-picker')).toBeNull();
    expect(el.querySelector('[data-settings]')).toBeTruthy();
  });

  it('offers direct BentoKit sign-in on a fresh device and returns from OIDC callback straight to vault unlock and synced rooms', async () => {
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const vmk = generateVaultMasterKey();
    const slot = await wrapVmkWithPassphrase(vmk, 'fresh-phone-passphrase', { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
    const vaultBlob: EncryptedVaultBlob = await sealVault(
      {
        v: 1,
        adkPublicKey,
        adkPrivateJwk,
        rooms: [
          { id: '11111111-1111-4111-8111-111111111111', title: 'Room One' },
          { id: '22222222-2222-4222-8222-222222222222', title: 'Room Two' },
        ],
      },
      vmk,
      [slot],
      1,
    );

    let linked = false;
    const account: AccountApi = {
      login: async () => 'http://127.0.0.1:9700/auth?state=s-fresh',
      complete: async () => {
        linked = true;
        return { linked: true, recovered: false, email: 'alice@example.test' };
      },
      status: async () => ({
        linked,
        ...(linked ? { hasVault: true, vaultVersion: 1 } : {}),
      }),
      signOut: async () => {
        linked = false;
      },
      vaultGet: async () => (linked ? vaultBlob : null),
      vaultPut: async expectedVersion => ({ version: expectedVersion + 1, updatedAt: Date.now() }),
      syncRoomsFromVault: async payload => {
        const synced: RecentRoom[] = payload.rooms.map(r => ({ id: r.id, title: r.title ?? 'Room' }));
        return { synced, certified: synced.length };
      },
    };

    const plane: DataPlane = {
      isLocal: false,
      label: 'Meshrooms',
      start: async () => ({ deviceId: 'dev-fresh-phone', recent: [], name: '' }),
      health: async () => ({ inviteRequired: false, accountSignIn: true }),
      roomInfo: async () => ({ title: 'Room One' }),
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

    const entry: EntryContext = {
      isLocal: false,
      accessTicket: null,
      pairLink: null,
      hostPins: {},
      createRoomHash: false,
      desktopAppHash: false,
      accountCallback: { state: 's-fresh', code: 'c-fresh' },
      locale: 'en',
      formatLocale: 'en',
    };

    TestBed.configureTestingModule({
      imports: [RoomsHome],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ENTRY_CONTEXT, useValue: entry },
      ],
    });

    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES]);
    TestBed.inject(PrefsStore).writeLocalPref('account-label', undefined);
    TestBed.inject(AccountSignInStore).take();
    TestBed.inject(AccountSignInStore).remember('s-fresh');

    const origShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
    const origClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      writable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute('open', '');
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      writable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute('open');
      },
    });

    try {
      const appRef = TestBed.inject(ApplicationRef);
      const fixture = TestBed.createComponent(RoomsHome);
      fixture.detectChanges();
      appRef.tick();

      // Direct sign-in card is rendered on the fresh-device home screen before rooms are synced.
      await vi.waitFor(() => {
        fixture.detectChanges();
        appRef.tick();
        expect((fixture.nativeElement as HTMLElement).querySelector('[data-home-account-sign-in-button]')).toBeTruthy();
      });

      // OIDC callback automatically opens Settings and displays the vault unlock form without hunting.
      await vi.waitFor(() => {
        fixture.detectChanges();
        appRef.tick();
        expect(document.body.querySelector('[data-vault-unlock-form]')).toBeTruthy();
      }, { timeout: 5000 });

      const passInput = document.body.querySelector('[data-vault-unlock-passphrase-input]') as HTMLInputElement;
      const unlockBtn = document.body.querySelector('[data-vault-unlock-submit]') as HTMLButtonElement;
      passInput.value = 'fresh-phone-passphrase';
      passInput.dispatchEvent(new Event('input'));
      unlockBtn.click();

      // Unlocking syncs both rooms, closes Settings automatically, and lands the user in their room list.
      await vi.waitFor(() => {
        fixture.detectChanges();
        appRef.tick();
        const el = fixture.nativeElement as HTMLElement;
        expect(el.textContent).toContain('Your rooms');
        expect(el.textContent).toContain('Room One');
        expect(el.textContent).toContain('Room Two');
        expect(el.querySelector('mr-recent-rooms')).toBeTruthy();
      }, { timeout: 10_000 });

      // Settings dialog has been asked to close (open=false / leaving DOM).
      const dialogHost = document.body.querySelector('mr-settings-dialog');
      expect(dialogHost?.closest('[open]') ?? null).toBeNull();
    } finally {
      if (origShowModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', origShowModal);
      else delete (HTMLDialogElement.prototype as { showModal?: unknown }).showModal;
      if (origClose) Object.defineProperty(HTMLDialogElement.prototype, 'close', origClose);
      else delete (HTMLDialogElement.prototype as { close?: unknown }).close;
      for (const node of Array.from(document.body.querySelectorAll('mr-dialog-host'))) node.remove();
    }
  }, 15_000);
});
