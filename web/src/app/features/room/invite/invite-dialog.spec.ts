import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import enInvite from '../../../../i18n/en/invite.json';
import enLocal from '../../../../i18n/en/local.json';
import enMesh from '../../../../i18n/en/mesh.json';
import enPairing from '../../../../i18n/en/pairing.json';
import ptBrInvite from '../../../../i18n/pt-BR/invite.json';
import ptBrLocal from '../../../../i18n/pt-BR/local.json';
import ptBrMesh from '../../../../i18n/pt-BR/mesh.json';
import ptBrPairing from '../../../../i18n/pt-BR/pairing.json';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { DialogService } from '../../../ui/dialog/dialog';
import { openInviteDialog, type InviteDialogResult } from './invite-dialog';

@Component({
  template: `<button type="button">Invite</button>`,
})
class InviteTriggerHost {
  readonly dialogs = inject(DialogService);
  lastResult: InviteDialogResult | undefined;
  readonly notices: string[] = [];

  async open(options: { isLocal?: boolean; withConnectPhone?: boolean; initialTab?: 'person' | 'agent' } = {}): Promise<void> {
    const ref = openInviteDialog(this.dialogs, {
      roomId: 'room-1',
      roomTitle: 'Design Sync',
      roomOrigin: 'https://example.test',
      shareUrl: 'https://example.test/r/room-1#key=abc',
      isLocal: options.isLocal ?? false,
      historyForNewcomers: true,
      host: true,
      viewerMemberId: 'm-you',
      agentVersion: '1.2.3',
      initialTab: options.initialTab,
      members: [],
      agentInvites: [],
      ...(options.withConnectPhone ? { onConnectPhone: () => this.notices.push('connect-phone') } : {}),
      onNotice: msg => this.notices.push(msg),
    });
    this.lastResult = await ref.afterClosed();
  }
}

describe('mr-invite-dialog', () => {
  beforeAll(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: () => ({
          matches: false,
          media: '',
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }),
      });
    }
    if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  });

  function createStubPlane() {
    const commandSpy = vi.fn(async (_roomId, action) => {
      if (action === 'agent-invite') return { token: 'tok-agent-123' };
      return {};
    });
    const plane = {
      isLocal: false,
      label: 'browser',
      command: commandSpy,
      events: () => () => {},
    } as unknown as DataPlane;
    return { plane, commandSpy };
  }

  async function setup() {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const { plane, commandSpy } = createStubPlane();
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'invite', 'pairing', 'local']);
    const fixture = TestBed.createComponent(InviteTriggerHost);
    await fixture.whenStable();
    return { fixture, commandSpy, prefs: TestBed.inject(PrefsStore) };
  }

  afterEach(() => {
    vi.useRealTimers();
    document.querySelectorAll('mr-dialog-host').forEach(el => el.remove());
  });

  it('focuses on Person and Agent tabs without a phone tab, switches cleanly, and delegates Connect phone when clicked', async () => {
    const { fixture } = await setup();
    const pending = fixture.componentInstance.open({ withConnectPhone: true });
    await fixture.whenStable();

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(dialog).toBeTruthy();

    // No My phone tab or embedded mr-phone-pairing in InviteDialog.
    const tabs = Array.from(dialog.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBe(2);
    expect(dialog.querySelector('mr-phone-pairing')).toBeNull();

    // Cross-tab "Invite an agent" button switches to Agent panel.
    const crossLink = dialog.querySelector('mr-person-invite .mr-person-invite__cross button') as HTMLButtonElement;
    crossLink.click();
    await fixture.whenStable();

    const panels = dialog.querySelectorAll('.mr-invite-stage__panel');
    expect(panels.length).toBe(2);
    expect(panels[0]?.classList.contains('is-active')).toBe(false);
    expect(panels[0]?.hasAttribute('inert')).toBe(true);
    expect(panels[1]?.classList.contains('is-active')).toBe(true);

    // Secondary "Connect your phone" link delegates out and closes InviteDialog.
    const phoneLink = dialog.querySelector('.mr-person-invite__phone-link button') as HTMLButtonElement;
    expect(phoneLink).toBeTruthy();
    phoneLink.click();
    await fixture.whenStable();
    await pending;
    expect(fixture.componentInstance.lastResult).toEqual({ action: 'connect-phone' });
    expect(fixture.componentInstance.notices).toContain('connect-phone');
  });

  it('supports BentoKit #164 link-only flow, prompt creation, and local-room agent CTA', async () => {
    const { fixture, commandSpy, prefs } = await setup();
    const pending = fixture.componentInstance.open({ initialTab: 'agent' });
    await fixture.whenStable();

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const chips = Array.from(dialog.querySelectorAll('mr-agent-invite [ngOption]')) as HTMLButtonElement[];
    const bentokitChip = chips.find(c => c.textContent?.includes('BentoKit'));
    expect(bentokitChip).toBeTruthy();
    bentokitChip!.click();
    await fixture.whenStable();

    expect(prefs.inviteHarness()).toBe('bentokit');
    expect(dialog.textContent).toContain('Create one-time link');
    expect(dialog.textContent).toContain('Settings › Channels › Add Channel › Meshrooms');

    const createBtn = dialog.querySelector('mr-agent-invite button[type="submit"]') as HTMLButtonElement;
    createBtn.click();
    await vi.advanceTimersByTimeAsync(100);
    await fixture.whenStable();

    expect(commandSpy).toHaveBeenCalledWith('room-1', 'agent-invite', { name: 'BentoKit' });
    expect(dialog.querySelector('mr-prompt-card')?.textContent).toContain('Link for BentoKit');
    expect(dialog.querySelector('ol[mrSteps]')).toBeTruthy();

    dialog.querySelector<HTMLButtonElement>('button.mr-btn--close')?.click();
    await fixture.whenStable();
    await pending;

    // Local room shows "Choose from my agents" instead of link creation form.
    const localPending = fixture.componentInstance.open({ isLocal: true, initialTab: 'agent' });
    await fixture.whenStable();
    const localDialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const chooseBtn = localDialog.querySelector('mr-agent-invite button') as HTMLButtonElement;
    expect(chooseBtn.textContent).toContain('Choose from my agents');
    chooseBtn.click();
    await fixture.whenStable();
    await localPending;
    expect(fixture.componentInstance.lastResult).toEqual({ action: 'local-agents' });
  });

  it('maintains EN and pt-BR key and placeholder parity across mesh, invite, pairing, and local catalogs', () => {
    const flatten = (obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> => {
      if (typeof obj === 'string') {
        out.set(prefix, obj);
        return out;
      }
      if (typeof obj === 'object' && obj !== null) {
        const entries = Object.entries(obj);
        if (entries.some(([k]) => k === 'one' || k === 'other' || k === 'many' || k === '=0')) {
          const oneOrOther = (obj as Record<string, string>)['other'] ?? '';
          out.set(prefix, oneOrOther);
          return out;
        }
        for (const [k, v] of entries) {
          flatten(v, prefix ? `${prefix}.${k}` : k, out);
        }
      }
      return out;
    };
    const placeholders = (text: string): string[] =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]!).sort();

    for (const [enCatalog, ptCatalog] of [
      [enMesh, ptBrMesh],
      [enInvite, ptBrInvite],
      [enPairing, ptBrPairing],
      [enLocal, ptBrLocal],
    ]) {
      const enMap = flatten(enCatalog);
      const ptMap = flatten(ptCatalog);
      expect([...ptMap.keys()].sort()).toEqual([...enMap.keys()].sort());
      for (const [key, enVal] of enMap) {
        expect(placeholders(ptMap.get(key) ?? '')).toEqual(placeholders(enVal));
      }
    }
  });
});
