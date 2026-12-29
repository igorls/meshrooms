import { Component, inject, signal } from '@angular/core';
import type { AgentHandoff, AgentInvite, BrowserMember } from '@domain/browser/protocol';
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
import type { RoomStore } from '../../../state/room/room-store';
import { DialogService } from '../../../ui/dialog/dialog';
import { openInviteDialog, type InviteDialogResult } from './invite-dialog';

@Component({
  template: `<button type="button">Invite</button>`,
})
class InviteTriggerHost {
  readonly dialogs = inject(DialogService);
  lastResult: InviteDialogResult | undefined;
  readonly notices: string[] = [];

  async open(
    options: {
      isLocal?: boolean;
      withConnectPhone?: boolean;
      initialTab?: 'person' | 'agent';
      replace?: { memberId: string; name: string };
      store?: RoomStore;
      newcomers?: 'after' | 'since' | 'all';
      newcomersSince?: number;
    } = {}
  ): Promise<void> {
    const ref = openInviteDialog(this.dialogs, {
      roomId: 'room-1',
      roomTitle: 'Design Sync',
      roomOrigin: 'https://example.test',
      shareUrl: 'https://example.test/r/room-1#key=abc',
      isLocal: options.isLocal ?? false,
      newcomers: options.newcomers ?? 'since',
      newcomersSince: options.newcomersSince,
      host: true,
      viewerMemberId: 'm-you',
      agentVersion: '1.2.3',
      initialTab: options.initialTab,
      ...(options.replace ? { replace: options.replace } : {}),
      ...(options.store ? { store: options.store } : {}),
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
    if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  });

  /** What the engine answers an agent invite with: the token, and the link secret this device's engine made. */
  let agentInviteAnswer: Record<string, unknown> = {};

  function createStubPlane() {
    const commandSpy = vi.fn(async (_roomId, action) => {
      if (action === 'agent-invite') return agentInviteAnswer;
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

  beforeEach(() => {
    agentInviteAnswer = { token: 'tok-agent-123', joinKey: 'K'.repeat(43) };
  });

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

  it('shows an error, never a link, when no link secret came back with the token', async () => {
    agentInviteAnswer = { token: 'tok-agent-123' };
    const { fixture, commandSpy } = await setup();
    const pending = fixture.componentInstance.open({ initialTab: 'agent' });
    await fixture.whenStable();
    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const chips = Array.from(dialog.querySelectorAll('mr-agent-invite [ngOption]')) as HTMLButtonElement[];
    chips.find(c => c.textContent?.includes('BentoKit'))!.click();
    await fixture.whenStable();
    (dialog.querySelector('mr-agent-invite button[type="submit"]') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(100);
    await fixture.whenStable();

    expect(commandSpy).toHaveBeenCalledWith('room-1', 'agent-invite', { name: 'BentoKit' });
    expect(dialog.querySelector('mr-prompt-card')).toBeNull();
    expect(dialog.textContent).not.toContain('tok-agent-123');
    expect(dialog.textContent).toContain('Couldn’t make the link. Try again.');

    dialog.querySelector<HTMLButtonElement>('button.mr-btn--close')?.click();
    await fixture.whenStable();
    await pending;
  });

  it('supports BentoKit #164 link-only flow, prompt creation, and local-room agent CTA', async () => {
    const { fixture, commandSpy, prefs } = await setup();
    const pending = fixture.componentInstance.open({ initialTab: 'agent' });
    await fixture.whenStable();

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const chips = Array.from(dialog.querySelectorAll('mr-agent-invite [ngOption]')) as HTMLButtonElement[];
    const bentokitChip = chips.find(c => c.textContent?.includes('BentoKit'));
    expect(bentokitChip).toBeTruthy();
    // Each known app's chip leads with its mark; "Something else" stays text
    expect(bentokitChip!.querySelector('svg[data-agent-mark]')?.getAttribute('data-agent-mark')).toBe('bentokit');
    const otherChip = chips.find(c => c.textContent?.includes('Something else'));
    expect(otherChip?.querySelector('svg[data-agent-mark]')).toBeNull();
    expect(otherChip?.querySelector('.mr-agent-invite__letter')).toBeNull();
    // An app with no brand mark (Muse) shows its badge letter in the mark's slot, hidden from screen readers.
    const museChip = chips.find(c => c.textContent?.includes('Muse'));
    expect(museChip?.querySelector('svg[data-agent-mark]')).toBeNull();
    const museLetter = museChip?.querySelector('.mr-agent-invite__mark.mr-agent-invite__letter');
    expect(museLetter?.textContent?.trim()).toBe('M');
    expect(museLetter?.getAttribute('aria-hidden')).toBe('true');
    expect(bentokitChip!.querySelector('.mr-agent-invite__letter')).toBeNull();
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

    // In the app, "Choose from my agents" leads, and an agent that runs elsewhere still gets a prompt or a link.
    const localPending = fixture.componentInstance.open({ isLocal: true, initialTab: 'agent', withConnectPhone: true });
    await fixture.whenStable();
    const localDialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(localDialog.querySelector('mr-agent-invite button[type="submit"]')).toBeTruthy();
    expect(localDialog.querySelectorAll('mr-agent-invite [ngOption]').length).toBeGreaterThan(1);
    // The app pairs a phone too.
    expect(localDialog.querySelector('.mr-person-invite__phone-link button')).toBeTruthy();
    const chooseBtn = localDialog.querySelector('mr-agent-invite [data-local-agents] button') as HTMLButtonElement;
    expect(chooseBtn.textContent).toContain('Choose from my agents');
    chooseBtn.click();
    await fixture.whenStable();
    await localPending;
    expect(fixture.componentInstance.lastResult).toEqual({ action: 'local-agents' });
  });

  it('says what an invited person will see of earlier messages under each setting', async () => {
    const fact = async (options: { newcomers: 'after' | 'since' | 'all'; newcomersSince?: number }) => {
      const { fixture } = await setup();
      void fixture.componentInstance.open(options);
      await fixture.whenStable();
      const text = document.querySelector('.mr-person-invite__facts')?.textContent ?? '';
      document.querySelectorAll('mr-dialog-host').forEach(el => el.remove());
      TestBed.resetTestingModule();
      return text;
    };
    expect(await fact({ newcomers: 'after' })).toContain('only see messages sent after they join');
    expect(await fact({ newcomers: 'all' })).toContain('can also see earlier messages, tasks and decisions when the host admits them');
    expect(await fact({ newcomers: 'since', newcomersSince: Date.UTC(2026, 11, 28, 15, 7) })).toMatch(/sent since December 28, 2026, .+, but nothing from before/);
    expect(await fact({ newcomers: 'since' })).toContain('since the host turned this on, but nothing from before');
  });

  it('offers the host to share earlier messages with an agent, unticked even when new members see everything', async () => {
    const { fixture, commandSpy } = await setup();
    const room = {
      members: signal<readonly BrowserMember[]>([{ id: 'm-you', name: 'Ana', role: 'human' }]),
      agentInvites: signal<readonly AgentInvite[]>([]),
      handoffs: signal<readonly AgentHandoff[]>([]),
      canOfferWorkspace: signal(true),
      canOfferHistory: signal(true),
    };
    void fixture.componentInstance.open({ initialTab: 'agent', newcomers: 'all', store: room as unknown as RoomStore });
    await fixture.whenStable();
    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const tick = dialog.querySelector<HTMLInputElement>('[data-agent-share-history] input')!;
    expect(tick.checked).toBe(false);
    expect(dialog.querySelector('[data-agent-share-history]')?.textContent).toContain('AI provider');
    const create = () => (dialog.querySelector('mr-agent-invite button[type="submit"]') as HTMLButtonElement).click();
    tick.click();
    await fixture.whenStable();
    create();
    await fixture.whenStable();
    expect(commandSpy).toHaveBeenCalledWith('room-1', 'agent-invite', expect.objectContaining({ shareHistory: true }));
    expect(commandSpy).not.toHaveBeenCalledWith('room-1', 'agent-invite', expect.objectContaining({ shareWorkspace: true }));
  });

  it('Replace agent: makes a link for that agent only, follows it to the handoff, and can cancel it', async () => {
    const { fixture, commandSpy } = await setup();
    const agent: BrowserMember = { id: 'a-deploy', name: 'Deploy Coordinator', role: 'agent', operatorId: 'm-you' };
    const room = {
      members: signal<readonly BrowserMember[]>([{ id: 'm-you', name: 'Ana', role: 'human' }, agent]),
      agentInvites: signal<readonly AgentInvite[]>([]),
      handoffs: signal<readonly AgentHandoff[]>([
        { id: 'h-earlier', at: 1, memberId: 'a-deploy', by: 'm-you', from: ['d-0'], to: 'd-1' },
      ]),
      canOfferWorkspace: signal(false),
      canOfferHistory: signal(true),
    };
    const pending = fixture.componentInstance.open({
      replace: { memberId: agent.id, name: agent.name },
      store: room as unknown as RoomStore,
    });
    await fixture.whenStable();

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(dialog.querySelector('#mr-invite-dialog-title')?.textContent?.trim()).toBe('Replace Deploy Coordinator');
    // Only the agent link: no tab for people, and no name to choose, the agent keeps its own.
    expect(dialog.querySelectorAll('[role="tab"]').length).toBe(0);
    expect(dialog.querySelector('mr-agent-invite input[type="text"]')).toBeNull();
    expect(dialog.textContent).toContain('keeps its place');
    // It is the same member: what was shared with it stays, so nothing is offered to tick.
    expect(dialog.querySelector('[data-agent-share-history]')).toBeNull();

    (dialog.querySelector('mr-agent-invite button[type="submit"]') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(100);
    await fixture.whenStable();
    expect(commandSpy).toHaveBeenCalledWith('room-1', 'agent-invite', { replaceMemberId: 'a-deploy' });
    expect(dialog.querySelector('mr-prompt-card')).toBeTruthy();

    // The room lists the link, then a handoff it hadn't reported before: the new agent app took over.
    room.agentInvites.set([{ name: agent.name, expiresAt: Date.now() + 900_000, replaceMemberId: agent.id }]);
    await fixture.whenStable();
    expect(dialog.textContent).not.toContain('runs on the new agent app');
    room.agentInvites.set([]);
    room.handoffs.update(list => [...list, { id: 'h-new', at: 2, memberId: 'a-deploy', by: 'm-you', from: ['d-1'], to: 'd-2' }]);
    await vi.advanceTimersByTimeAsync(1_100);
    await fixture.whenStable();
    expect(dialog.textContent).toContain('Deploy Coordinator runs on the new agent app');
    expect(fixture.componentInstance.notices).toContain('Deploy Coordinator now runs on the new agent app.');

    dialog.querySelector<HTMLButtonElement>('button.mr-btn--close')?.click();
    await fixture.whenStable();
    await pending;

    // A second link, cancelled before anyone used it: the agent stays as it is.
    const again = fixture.componentInstance.open({
      replace: { memberId: agent.id, name: agent.name },
      store: room as unknown as RoomStore,
    });
    await fixture.whenStable();
    const second = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    (second.querySelector('mr-agent-invite button[type="submit"]') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(100);
    await fixture.whenStable();
    const cancel = Array.from(second.querySelectorAll('mr-agent-invite button')).find(
      b => b.textContent?.trim() === 'Cancel replacement'
    ) as HTMLButtonElement;
    expect(cancel).toBeTruthy();
    cancel.click();
    await vi.advanceTimersByTimeAsync(100);
    await fixture.whenStable();
    expect(commandSpy).toHaveBeenCalledWith('room-1', 'agent-invite', { replaceMemberId: 'a-deploy', cancel: true });
    expect(fixture.componentInstance.notices).toContain('Replacement cancelled. Deploy Coordinator stays as it is.');
    // Back to the form, nothing pending.
    expect(second.querySelector('mr-agent-invite button[type="submit"]')).toBeTruthy();
    second.querySelector<HTMLButtonElement>('button.mr-btn--close')?.click();
    await fixture.whenStable();
    await again;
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
