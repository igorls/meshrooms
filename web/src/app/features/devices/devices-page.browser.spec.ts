import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Router, RouterOutlet, provideRouter, withComponentInputBinding } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { ControlPeer, ControlState } from '@domain/browser/control-client';
import type { HarnessId, SessionListing } from './devices.model';
import axe from 'axe-core';
import enCommon from '../../../i18n/en/common.json';
import ptBrCommon from '../../../i18n/pt-BR/common.json';
import enDevices from '../../../i18n/en/devices.json';
import ptBrDevices from '../../../i18n/pt-BR/devices.json';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type { EnrolledMachineRecord, RemoteTurnRecord } from '../../state/devices/control-storage';
import {
  DevicesStore,
  type ActiveEnrolment,
  type MachineHello,
} from '../../state/devices/devices-store';
import { CopyFieldHarness } from '../../ui/copy-field/copy-field.harness';
import { DialogHarness } from '../../ui/dialog/dialog.harness';
import { SelectHarness } from '../../ui/select/select.harness';
import { DevicesPage } from './devices-page';

@Component({
  imports: [RouterOutlet],
  template: `<router-outlet />`,
})
class BrowserRouterHost {}

describe('DevicesPage (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  async function setupBrowser(options: { failEnrol?: boolean } = {}) {
    const now = Date.now() - 90_000;
    const machines = signal<readonly EnrolledMachineRecord[]>([
      {
        device: 'dev-alpha',
        sign: 's-alpha',
        enc: 'e-alpha',
        encVersion: 1,
        encSig: 'sig-alpha',
        name: 'Alpha Workstation',
        platform: 'linux',
        enrolledAt: now,
      },
    ]);
    const peers = signal<readonly ControlPeer[]>([{ device: 'dev-alpha', online: true }]);
    const offers = signal<readonly string[]>(['offer-pending-1']);
    const connectionState = signal<ControlState>('ready');
    const hellos = signal<Readonly<Record<string, MachineHello>>>({
      'dev-alpha': {
        ok: true,
        machine: { name: 'Alpha Workstation', platform: 'linux' },
        harnesses: [
          { harness: 'claude', label: 'Claude Code', detected: true, sessionsAvailable: true },
          { harness: 'codex', label: 'Codex', detected: true, sessionsAvailable: true },
        ],
        capabilities: ['prompt'],
        policy: { enabled: true, harnesses: ['claude', 'codex'] },
        trusted: true,
      },
    });
    const sessions = signal<Readonly<Record<string, SessionListing>>>({
      'dev-alpha:claude': {
        harness: 'claude',
        sessionsAvailable: true,
        truncated: false,
        sessions: [
          {
            id: 'sess-a1',
            title: 'Verify control flow',
            folder: '/srv/alpha',
            lastActiveAt: new Date(now).toISOString(),
          },
        ],
      },
      'dev-alpha:codex': {
        harness: 'codex',
        sessionsAvailable: true,
        truncated: false,
        sessions: [
          {
            id: 'sess-codex-1',
            title: 'Codex rollout',
            folder: '/srv/codex',
            lastActiveAt: new Date(now).toISOString(),
          },
        ],
      },
    });
    const turns = signal<Readonly<Record<string, readonly RemoteTurnRecord[]>>>({
      'dev-alpha:claude:sess-a1': [
        {
          turnId: 'turn-run-1',
          requestId: 'req-run-1',
          sessionKey: 'dev-alpha:claude:sess-a1',
          machineDevice: 'dev-alpha',
          harness: 'claude',
          sessionId: 'sess-a1',
          prompt: 'Run integration checks',
          status: 'running',
          at: now,
          updatedAt: now,
        },
      ],
    });
    const enrolment = signal<ActiveEnrolment | null>(null);
    const words = signal<string | null>(null);
    const busy = signal(false);
    const error = signal<unknown>(null);
    const supported = signal(true);

    const mockStore = {
      machines: machines.asReadonly(),
      peers: peers.asReadonly(),
      offers: offers.asReadonly(),
      connectionState: connectionState.asReadonly(),
      hellos: hellos.asReadonly(),
      sessions: sessions.asReadonly(),
      turns: turns.asReadonly(),
      enrolment: enrolment.asReadonly(),
      words: words.asReadonly(),
      codeChanged: () => words.set(null),
      showWords: async (code: string) => {
        words.set(code.trim() ? 'cobalt harbor lantern meadow quartz' : null);
        return words();
      },
      busy: busy.asReadonly(),
      error: error.asReadonly(),
      supported: supported.asReadonly(),
      viaDevice: signal(false).asReadonly(),
      serviceOrigin: signal('https://example.test').asReadonly(),
      loadMachines: async () => machines(),
      connect: async () => undefined,
      disconnect: () => undefined,
      startEnrolment: async (origin: string, browserName: string) => {
        if (options.failEnrol) {
          error.set(new Error('Signing failed'));
          return null;
        }
        error.set(null);
        const created: ActiveEnrolment = {
          url: ['meshrooms', `//control?v=2&origin=${encodeURIComponent(origin)}&name=${encodeURIComponent(browserName)}`].join(':'),
            secret: new Uint8Array(32),
          expiresAt: Date.now() + 900_000,
        };
        enrolment.set(created);
        return created;
      },
      cancelEnrolment: () => {
        enrolment.set(null);
      },
      removeMachine: async (deviceId: string) => {
        machines.update(list => list.filter(m => m.device !== deviceId));
      },
      fetchHello: async (machineDevice: string) => hellos()[machineDevice] ?? null,
      fetchSessions: async (machineDevice: string, harness: HarnessId) =>
        sessions()[`${machineDevice}:${harness}`] ?? null,
      loadSessionTurns: async (machineDevice: string, harness: HarnessId, sessionId: string) =>
        turns()[`${machineDevice}:${harness}:${sessionId}`] ?? [],
      sendPrompt: async (machineDevice: string, harness: HarnessId, sessionId: string, text: string) => {
        const key = `${machineDevice}:${harness}:${sessionId}`;
        const rec: RemoteTurnRecord = {
          turnId: 'turn-done-2',
          requestId: 'req-done-2',
          sessionKey: key,
          machineDevice,
          harness,
          sessionId,
          prompt: text,
          reply: 'All checks passed cleanly.',
          status: 'done',
          at: Date.now(),
          updatedAt: Date.now(),
        };
        turns.update(prev => ({
          ...prev,
          [key]: [...(prev[key] ?? []), rec],
        }));
        return rec;
      },
      cancelTurn: async (machineDevice: string, turnId: string) => {
        turns.update(prev => {
          const next = { ...prev };
          for (const [k, list] of Object.entries(next)) {
            next[k] = list.map(t =>
              t.turnId === turnId && t.machineDevice === machineDevice
                ? { ...t, status: 'failed' as const, errorCode: 'cancelled' }
                : t
            );
          }
          return next;
        });
        return true;
      },
    };

    const mockPlane: Partial<DataPlane> = {
      isLocal: false,
      label: 'Browser',
      health: async () => ({}),
      events: () => () => undefined,
      setVisibility: () => undefined,
      control: {} as DataPlane['control'],
    };

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async (lang, ns) => {
            if (ns === 'devices') {
              return (lang === 'pt-BR' ? ptBrDevices : enDevices) as unknown as Record<string, unknown>;
            }
            return (lang === 'pt-BR' ? ptBrCommon : enCommon) as unknown as Record<string, unknown>;
          },
          detectLanguage: false,
        }),
        provideRouter(
          [{ path: 'devices', component: DevicesPage }],
          withComponentInputBinding()
        ),
        { provide: DATA_PLANE, useValue: mockPlane },
        { provide: DevicesStore, useValue: mockStore },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'devices']);
    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(BrowserRouterHost);
    const loader = TestbedHarnessEnvironment.loader(fixture);
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    return {
      fixture,
      router,
      i18n,
      loader,
      rootLoader,
      signals: { machines, enrolment, error },
    };
  }

  it('handles deep links, harness switching, prompt/reply/cancel, light/dark themes, pt-BR, and passes axe', async () => {
    const { fixture, router, i18n, loader } = await setupBrowser();
    await router.navigate(['/devices'], {
      queryParams: { machine: 'dev-alpha', session: 'sess-a1' },
    });
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('select')).toBeNull();
    expect(hostEl.textContent).toContain('Verify control flow');
    expect(hostEl.textContent).toContain('Run integration checks');

    // Cancel running turn
    const cancelBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Cancel turn'
    ) as HTMLButtonElement;
    cancelBtn.click();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('The turn was cancelled.');

    // Send prompt in session pane
    const textarea = hostEl.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'Report status';
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    const sendBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Send prompt'
    ) as HTMLButtonElement;
    sendBtn.click();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('All checks passed cleanly.');

    // Back on the machine's own screen, its harnesses are radios
    await router.navigate(['/devices'], { queryParams: { machine: 'dev-alpha' } });
    await fixture.whenStable();
    expect(hostEl.querySelector('h1')?.textContent).toContain('Alpha Workstation');
    const codexRadio = Array.from(
      hostEl.querySelectorAll<HTMLInputElement>('[role="radiogroup"] input[type="radio"]')
    ).find(input => input.closest('label')?.textContent?.trim() === 'Codex');
    expect(codexRadio).toBeTruthy();
    codexRadio?.click();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Codex rollout');

    // Axe accessibility in light mode
    const lightAxe = await axe.run(hostEl);
    const lightSerious = lightAxe.violations.filter(
      v => v.impact === 'serious' || v.impact === 'critical'
    );
    expect(lightSerious).toEqual([]);

    // Switch to dark mode, flush style recalc + CSS transitions, and verify axe
    expect(getComputedStyle(document.body).backgroundColor).toBe('rgb(238, 241, 245)');
    document.documentElement.setAttribute('data-theme', 'dark');
    // The dark page colour, --color-page in src/styles/tokens.css (#111926 since the room redesign).
    expect(getComputedStyle(document.body).backgroundColor).toBe('rgb(17, 25, 38)');
    // Settled, not all: a dropdown still closing is taken off the page, which cancels what was running on it.
    // Only the ones that end: the mesh's pulses and the running turn's beat go on for as long as they are true.
    await Promise.allSettled(
      document
        .getAnimations()
        .filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
        .map(a => a.finished)
    );
    await fixture.whenStable();
    const darkAxe = await axe.run(hostEl);
    const darkSerious = darkAxe.violations.filter(
      v => v.impact === 'serious' || v.impact === 'critical'
    );
    expect(darkSerious).toEqual([]);

    // Switch to pt-BR
    // The list keeps the machine filter as the custom mr-select, and passes axe too
    await router.navigate(['/devices']);
    await fixture.whenStable();
    const selects = await loader.getAllHarnesses(SelectHarness);
    expect(selects.length).toBeGreaterThanOrEqual(1);
    const listAxe = await axe.run(hostEl);
    expect(listAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    await i18n.setLang('pt-BR');
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Dispositivos');
    expect(hostEl.textContent).toContain('Máquinas vinculadas');
  });

  it('opens EnrolDialog via DialogService with 5 words, copyable meshrooms://control link, enrolled state, and inline revoke', async () => {
    const { fixture, router, rootLoader, signals } = await setupBrowser();
    await router.navigate(['/devices']);
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    const controlBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Control this machine'
    ) as HTMLButtonElement;
    controlBtn.click();
    await fixture.whenStable();

    const dialogHarness = await rootLoader.getHarness(DialogHarness);
    expect(await dialogHarness.isOpen()).toBe(true);
    expect(await dialogHarness.isModal()).toBe(true);
    expect(await dialogHarness.getTitleText()).toBe('Control a machine');

    const dialogEl = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    // No words before the code the Meshrooms app on the other computer shows is typed here.
    expect(dialogEl.querySelectorAll('.mr-word-grid__word').length).toBe(0);
    const showWords = Array.from(dialogEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Show the words'
    ) as HTMLButtonElement;
    expect(showWords.disabled).toBe(true);
    const codeInput = dialogEl.querySelector('input.mr-enrol__code') as HTMLInputElement;
    codeInput.value = 'acorn actor adapt agent';
    codeInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(showWords.disabled).toBe(false);
    showWords.click();
    await fixture.whenStable();
    await expect.poll(() => dialogEl.querySelectorAll('.mr-word-grid__word').length).toBe(5);
    const words = Array.from(dialogEl.querySelectorAll('.mr-word-grid__word')).map(el =>
      el.textContent?.trim()
    );
    expect(words).toEqual(['cobalt', 'harbor', 'lantern', 'meadow', 'quartz']);
    // Editing the code takes the words down at once: they were for the code as it was.
    codeInput.value = 'acorn actor adapt alarm';
    codeInput.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(dialogEl.querySelectorAll('.mr-word-grid__word').length).toBe(0);

    const copyHarness = await rootLoader.getHarness(CopyFieldHarness);
    expect(await copyHarness.getValue()).toContain('//control?v=2');

    // Simulate machine completing enrolment
    signals.machines.update(prev => [
      ...prev,
      {
        device: 'dev-beta',
        sign: 's-beta',
        enc: 'e-beta',
        encVersion: 1,
        encSig: 'sig-beta',
        name: 'Beta Laptop',
        platform: 'win32',
        enrolledAt: Date.now(),
      },
    ]);
    signals.enrolment.set(null);
    await fixture.whenStable();

    expect(dialogEl.textContent).toContain('Machine enrolled');
    expect(dialogEl.textContent).toContain('Beta Laptop (win32) is now linked to this browser.');

    // Inline revoke inside dialog
    const revokeBtn = Array.from(dialogEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Revoke'
    ) as HTMLButtonElement;
    revokeBtn.click();
    await fixture.whenStable();
    expect(dialogEl.querySelector('mr-inline-confirm')).toBeTruthy();

    const confirmRevoke = Array.from(dialogEl.querySelectorAll('mr-inline-confirm button')).find(
      b => b.textContent?.trim() === 'Revoke'
    ) as HTMLButtonElement;
    confirmRevoke.click();
    await fixture.whenStable();
    expect(signals.machines().some(m => m.device === 'dev-alpha')).toBe(false);

    await dialogHarness.confirm();
    // The dialog leaves once its exit has played.
    await expect.poll(() => document.querySelector('dialog[mrDialog]')).toBeNull();
  });

  it('displays error notice when enrolment fails inside EnrolDialog', async () => {
    const { fixture, router, rootLoader } = await setupBrowser({ failEnrol: true });
    await router.navigate(['/devices']);
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    const enrolBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.includes('Control a machine')
    ) as HTMLButtonElement;
    enrolBtn.click();
    await fixture.whenStable();

    const dialogHarness = await rootLoader.getHarness(DialogHarness);
    expect(await dialogHarness.isOpen()).toBe(true);
    const bodyText = await dialogHarness.getBodyText();
    expect(bodyText).toContain('Could not start enrolment');
  });
});
