import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { ENTRY_CONTEXT, type AccountCallback, type EntryContext } from '../../boot/entry-context';
import { DATA_PLANE, type AccountApi, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { AccountSection } from './account-section';

type Calls = { complete: [string, string][]; signOut: number };

function fakeAccount(linked: boolean, recovered = false): { api: AccountApi; calls: Calls; state: { linked: boolean } } {
  const calls: Calls = { complete: [], signOut: 0 };
  const state = { linked };
  const api: AccountApi = {
    login: async () => 'http://127.0.0.1:9700/auth?state=s1',
    complete: async (s, code) => {
      calls.complete.push([s, code]);
      state.linked = true;
      return { linked: true, recovered, email: 'leo@example.test' };
    },
    status: async () => ({ linked: state.linked }),
    signOut: async () => {
      calls.signOut++;
      state.linked = false;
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

async function render(account: AccountApi, accountCallback: AccountCallback | null, pendingState?: string) {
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
  const fixture = TestBed.createComponent(AccountSection);
  let changed = 0;
  fixture.componentInstance.accessChanged.subscribe(() => changed++);
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await Promise.resolve();
  }
  fixture.detectChanges();
  return { el: fixture.nativeElement as HTMLElement, fixture, changed: () => changed };
}

describe('AccountSection', () => {
  it('finishes the sign-in this tab started and says room creation is back', async () => {
    const { api, calls } = fakeAccount(false, true);
    const { el, changed } = await render(api, { state: 's1', code: 'c1' }, 's1');
    expect(calls.complete).toEqual([['s1', 'c1']]);
    expect(changed()).toBe(1);
    expect(el.querySelector('[data-account-outcome]')?.textContent).toContain('can create rooms again');
    expect(el.querySelector('[data-account-signed-in]')?.textContent).toContain('leo@example.test');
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
});
