import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterOutlet, provideRouter, withComponentInputBinding } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { ControlPeer, ControlState } from '@domain/browser/control-client';
import type { HarnessId, SessionListing } from './devices.model';
import enCommon from '../../../i18n/en/common.json';
import ptBrCommon from '../../../i18n/pt-BR/common.json';
import enDevices from '../../../i18n/en/devices.json';
import ptBrDevices from '../../../i18n/pt-BR/devices.json';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type { RemoteTurnRecord } from '../../state/devices/control-storage';
import {
  DevicesStore,
  type ActiveEnrolment,
  type HermesBindRequest,
  type HermesControlRequest,
  type HermesRemoteAgent,
  type MachineHello,
} from '../../state/devices/devices-store';
import { DialogService } from '../../ui/dialog/dialog';
import { DevicesPage } from './devices-page';

@Component({
  imports: [RouterOutlet],
  template: `<router-outlet />`,
})
class RouterHost {}

function flattenJson(obj: unknown, prefix = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.set(path, v);
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.some(p => p === 'one' || p === 'other' || p === '=0' || p === 'few' || p === 'many')) {
        out.set(path, v);
      } else {
        flattenJson(v, path, out);
      }
    }
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort();
}

function createFakeDevicesStore(options: {
  supported?: boolean;
  machines?: readonly {
    device: string;
    sign: string;
    enc: string;
    encVersion: number;
    encSig: string;
    name: string;
    platform: string;
    enrolledAt: number;
  }[];
  peers?: readonly ControlPeer[];
  offers?: readonly string[];
  hellos?: Readonly<Record<string, MachineHello>>;
  sessions?: Readonly<Record<string, SessionListing>>;
  hermesAgents?: Readonly<Record<string, readonly HermesRemoteAgent[]>>;
  turns?: Readonly<Record<string, readonly RemoteTurnRecord[]>>;
} = {}) {
  const machines = signal(options.machines ?? []);
  const peers = signal<readonly ControlPeer[]>(options.peers ?? []);
  const offers = signal<readonly string[]>(options.offers ?? []);
  const connectionState = signal<ControlState>('ready');
  const hellos = signal<Readonly<Record<string, MachineHello>>>(options.hellos ?? {});
  const sessions = signal<Readonly<Record<string, SessionListing>>>(options.sessions ?? {});
  const hermesAgents = signal<Readonly<Record<string, readonly HermesRemoteAgent[]>>>(options.hermesAgents ?? {});
  const turns = signal<Readonly<Record<string, readonly RemoteTurnRecord[]>>>(options.turns ?? {});
  const enrolment = signal<ActiveEnrolment | null>(null);
  const words = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<unknown>(null);
  const supported = signal(options.supported ?? true);

  const calls = {
    loadMachines: 0,
    connect: 0,
    startEnrolment: [] as Array<{ origin: string; browserName: string }>,
    removeMachine: [] as string[],
    fetchHello: [] as string[],
    fetchSessions: [] as Array<{ machineDevice: string; harness: HarnessId }>,
    fetchHermesAgents: [] as string[],
    requestHermesBind: [] as Array<{ machineDevice: string; req: HermesBindRequest }>,
    controlHermesAgent: [] as Array<{ machineDevice: string; req: HermesControlRequest }>,
    loadSessionTurns: [] as Array<{ machineDevice: string; harness: HarnessId; sessionId: string }>,
    sendPrompt: [] as Array<{ machineDevice: string; harness: HarnessId; sessionId: string; text: string }>,
    cancelTurn: [] as Array<{ machineDevice: string; turnId: string }>,
  };

  const store = {
    machines: machines.asReadonly(),
    peers: peers.asReadonly(),
    offers: offers.asReadonly(),
    connectionState: connectionState.asReadonly(),
    hellos: hellos.asReadonly(),
    sessions: sessions.asReadonly(),
    hermesAgents: hermesAgents.asReadonly(),
    turns: turns.asReadonly(),
    enrolment: enrolment.asReadonly(),
    words: words.asReadonly(),
    codeChanged: () => words.set(null),
    showWords: async (code: string) => {
      words.set(code.trim() ? 'amber cedar falcon maple river' : null);
      return words();
    },
    busy: busy.asReadonly(),
    error: error.asReadonly(),
    supported: supported.asReadonly(),
    viaDevice: signal(false).asReadonly(),
    serviceOrigin: signal('https://example.test').asReadonly(),
    loadMachines: async () => {
      calls.loadMachines++;
      return machines();
    },
    connect: async () => {
      calls.connect++;
    },
    disconnect: () => undefined,
    startEnrolment: async (origin: string, browserName: string) => {
      calls.startEnrolment.push({ origin, browserName });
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
      calls.removeMachine.push(deviceId);
      machines.update(list => list.filter(m => m.device !== deviceId));
    },
    fetchHello: async (machineDevice: string) => {
      calls.fetchHello.push(machineDevice);
      return hellos()[machineDevice] ?? null;
    },
    fetchSessions: async (machineDevice: string, harness: HarnessId) => {
      calls.fetchSessions.push({ machineDevice, harness });
      return sessions()[`${machineDevice}:${harness}`] ?? null;
    },
    fetchHermesAgents: async (machineDevice: string) => {
      calls.fetchHermesAgents.push(machineDevice);
      return hermesAgents()[machineDevice] ?? [];
    },
    requestHermesBind: async (machineDevice: string, req: HermesBindRequest) => {
      calls.requestHermesBind.push({ machineDevice, req });
      const updated = (hermesAgents()[machineDevice] ?? []).map(a =>
        a.identityId === req.identityId && a.roomId === req.roomId
          ? {
              ...a,
              state: 'awaiting-approval' as const,
              approvalId: 'appr-1',
              approvalKind: req.mode === 'existing' ? ('bind-existing' as const) : ('bind-new' as const),
              canBind: false,
            }
          : a
      );
      hermesAgents.update(prev => ({ ...prev, [machineDevice]: updated }));
      return { approvalId: 'appr-1', agents: updated };
    },
    controlHermesAgent: async (machineDevice: string, req: HermesControlRequest) => {
      calls.controlHermesAgent.push({ machineDevice, req });
      const updated = (hermesAgents()[machineDevice] ?? []).map(a => {
        if (a.identityId !== req.identityId || a.roomId !== req.roomId) return a;
        if (req.action === 'pause') return { ...a, state: 'paused' as const, canPause: false, canResume: true, canTurnOff: true };
        if (req.action === 'off') return { ...a, state: 'off' as const, canPause: false, canResume: false, canTurnOff: false, canBind: true };
        if (req.action === 'check') return { ...a, mention: { ...a.mention, status: 'handled' as const, handledCount: 2 } };
        return a;
      });
      hermesAgents.update(prev => ({ ...prev, [machineDevice]: updated }));
      const hit = updated.find(a => a.identityId === req.identityId && a.roomId === req.roomId) ?? null;
      return { mention: hit?.mention ?? null, agents: updated };
    },
    loadSessionTurns: async (machineDevice: string, harness: HarnessId, sessionId: string) => {
      calls.loadSessionTurns.push({ machineDevice, harness, sessionId });
      return turns()[`${machineDevice}:${harness}:${sessionId}`] ?? [];
    },
    sendPrompt: async (machineDevice: string, harness: HarnessId, sessionId: string, text: string) => {
      calls.sendPrompt.push({ machineDevice, harness, sessionId, text });
      const key = `${machineDevice}:${harness}:${sessionId}`;
      const record: RemoteTurnRecord = {
        turnId: 'turn-new',
        requestId: 'req-new',
        sessionKey: key,
        machineDevice,
        harness,
        sessionId,
        prompt: text,
        reply: 'Done from remote agent.',
        status: 'done',
        truncated: true,
        at: Date.now(),
        updatedAt: Date.now(),
      };
      turns.update(prev => ({
        ...prev,
        [key]: [...(prev[key] ?? []), record],
      }));
      return record;
    },
    cancelTurn: async (machineDevice: string, turnId: string) => {
      calls.cancelTurn.push({ machineDevice, turnId });
      return true;
    },
  };

  return { store, signals: { machines, peers, offers, connectionState, hellos, sessions, hermesAgents, turns, enrolment, error }, calls };
}

describe('DevicesPage & Devices i18n dictionaries', () => {
  it('keeps EN and pt-BR devices.json dictionaries in complete key, plural, and placeholder parity', () => {
    const enFlat = flattenJson(enDevices);
    const ptFlat = flattenJson(ptBrDevices);

    expect([...enFlat.keys()]).toEqual([...ptFlat.keys()]);
    for (const [key, enVal] of enFlat) {
      const ptVal = ptFlat.get(key);
      expect(ptVal, `missing pt-BR key ${key}`).toBeDefined();
      if (typeof enVal === 'string') {
        expect(typeof ptVal).toBe('string');
        const ptStr = ptVal as string;
        expect(enVal.length).toBeGreaterThan(0);
        expect(ptStr.length).toBeGreaterThan(0);
        expect(enVal).toBe(enVal.trim());
        expect(ptStr).toBe(ptStr.trim());
        expect(enVal.includes('{{')).toBe(false);
        expect(ptStr.includes('{{')).toBe(false);
        expect(placeholdersOf(ptStr)).toEqual(placeholdersOf(enVal));
      } else if (typeof enVal === 'object' && enVal !== null) {
        const sObj = enVal as Record<string, string>;
        const dObj = ptVal as Record<string, string>;
        expect('one' in dObj && 'other' in dObj).toBe(true);
        expect('=0' in dObj).toBe('=0' in sObj);
        const refParams = placeholdersOf(sObj.other ?? '');
        for (const text of Object.values(dObj)) {
          expect(placeholdersOf(text)).toEqual(refParams);
        }
      }
    }
  });

  async function setup(options: { fakeStore?: ReturnType<typeof createFakeDevicesStore> } = {}) {
    const fakeStore = options.fakeStore ?? createFakeDevicesStore();

    const fakePlane: Partial<DataPlane> = {
      isLocal: false,
      label: 'Test plane',
      health: async () => ({}),
      control: {} as DataPlane['control'],
      // The page's tab bar reads the rooms' store, which listens to the plane.
      events: () => () => undefined,
      setVisibility: () => undefined,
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
        { provide: DATA_PLANE, useValue: fakePlane },
        { provide: DevicesStore, useValue: fakeStore.store },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces(['common', 'devices']);
    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(RouterHost);
    return { fixture, router, i18n, fakeStore };
  }

  it('walks list, machine and session screens, prompts and cancels, shows setup steps, and revokes', async () => {
    const now = Date.now() - 120_000;
    const fake = createFakeDevicesStore({
      machines: [
        {
          device: 'dev-1',
          sign: 's1',
          enc: 'e1',
          encVersion: 1,
          encSig: 'sig1',
          name: 'Studio Mac',
          platform: 'darwin',
          enrolledAt: now,
        },
        {
          device: 'dev-2',
          sign: 's2',
          enc: 'e2',
          encVersion: 1,
          encSig: 'sig2',
          name: 'Build Box',
          platform: 'linux',
          enrolledAt: now,
        },
      ],
      peers: [
        { device: 'dev-1', online: true },
        { device: 'dev-2', online: false, lastSeen: now },
      ],
      offers: ['offer-999'],
      hellos: {
        'dev-1': {
          ok: true,
          machine: { name: 'Studio Mac', platform: 'darwin' },
          harnesses: [
            { harness: 'claude', label: 'Claude Code', detected: true, sessionsAvailable: true },
            { harness: 'codex', label: 'Codex', detected: true, sessionsAvailable: true },
          ],
          capabilities: ['prompt'],
          policy: { enabled: true, harnesses: ['claude'] },
          trusted: true,
        },
        'dev-2': {
          ok: true,
          machine: { name: 'Build Box', platform: 'linux' },
          harnesses: [
            { harness: 'claude', label: 'Claude Code', detected: true, sessionsAvailable: true },
          ],
          capabilities: [],
          policy: { enabled: false, harnesses: [] },
          trusted: false,
        },
      },
      sessions: {
        'dev-1:claude': {
          harness: 'claude',
          sessionsAvailable: true,
          truncated: false,
          sessions: [
            {
              id: 'sess-1',
              title: 'Refactor auth flow',
              folder: '/srv/work/auth',
              lastActiveAt: new Date(now).toISOString(),
            },
          ],
        },
      },
      turns: {
        'dev-1:claude:sess-1': [
          {
            turnId: 'turn-running',
            requestId: 'req-1',
            sessionKey: 'dev-1:claude:sess-1',
            machineDevice: 'dev-1',
            harness: 'claude',
            sessionId: 'sess-1',
            prompt: 'Check failing specs',
            status: 'running',
            at: now,
            updatedAt: now,
          },
        ],
      },
    });

    const { fixture, router, i18n } = await setup({ fakeStore: fake });
    const hostEl = fixture.nativeElement as HTMLElement;

    // The list: one line per machine, and nothing of what is inside them
    await router.navigate(['/devices']);
    await fixture.whenStable();
    expect(hostEl.querySelector('select')).toBeNull();
    expect(hostEl.querySelector('h1')?.textContent).toContain('Devices');
    expect(hostEl.textContent).toContain('Studio Mac');
    expect(hostEl.textContent).toContain('Ready');
    expect(hostEl.textContent).toContain('Build Box');
    expect(hostEl.textContent).toContain('Offline');
    expect(hostEl.textContent).toContain('offer-999');
    expect(hostEl.textContent).toContain('Control this machine');
    expect(hostEl.textContent).not.toContain('Refactor auth flow');

    // Opening a machine moves to its own screen, by the address
    const studioRow = Array.from(hostEl.querySelectorAll<HTMLButtonElement>('mr-machine-row button')).find(b =>
      b.textContent?.includes('Studio Mac')
    );
    studioRow?.click();
    await fixture.whenStable();
    expect(router.url).toContain('machine=dev-1');
    expect(hostEl.querySelector('h1')?.textContent).toContain('Studio Mac');
    expect(hostEl.textContent).toContain('Refactor auth flow');
    expect(hostEl.textContent).toContain('/srv/work/auth');
    expect(hostEl.textContent).not.toContain('Build Box');
    expect(hostEl.textContent).not.toContain('Check failing specs');

    // Opening a session moves to the session's screen
    const sessionRow = Array.from(hostEl.querySelectorAll<HTMLButtonElement>('mr-device-card li button')).find(b =>
      b.textContent?.includes('Refactor auth flow')
    );
    sessionRow?.click();
    await fixture.whenStable();
    expect(router.url).toContain('session=sess-1');
    expect(hostEl.querySelector('h1')?.textContent).toContain('Refactor auth flow');
    expect(hostEl.textContent).toContain('Check failing specs');
    expect(fake.calls.loadSessionTurns).toContainEqual({
      machineDevice: 'dev-1',
      harness: 'claude',
      sessionId: 'sess-1',
    });

    // Cancel running turn
    const cancelBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Cancel turn'
    ) as HTMLButtonElement;
    cancelBtn.click();
    await fixture.whenStable();
    expect(fake.calls.cancelTurn).toEqual([{ machineDevice: 'dev-1', turnId: 'turn-running' }]);

    // Send prompt -> adds truncated reply
    const textarea = hostEl.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'Summarize the diff';
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const sendBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Send prompt'
    ) as HTMLButtonElement;
    sendBtn.click();
    await fixture.whenStable();

    expect(fake.calls.sendPrompt).toEqual([
      { machineDevice: 'dev-1', harness: 'claude', sessionId: 'sess-1', text: 'Summarize the diff' },
    ]);
    expect(hostEl.textContent).toContain('Done from remote agent.');
    expect(hostEl.textContent).toContain('Truncated (256 KiB limit)');

    // Switch to pt-BR
    await i18n.setLang('pt-BR');
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Enviar comando');
    await router.navigate(['/devices']);
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Dispositivos');
    expect(hostEl.textContent).toContain('Máquinas vinculadas');

    // A machine that is not ready shows its setup steps instead of sessions
    await router.navigate(['/devices'], { queryParams: { machine: 'dev-2' } });
    await fixture.whenStable();
    expect(hostEl.querySelector('mr-machine-setup')).toBeTruthy();
    expect(hostEl.querySelector('[role="radiogroup"]')).toBeNull();

    // Revoke via DialogService.confirm
    const dialogs = TestBed.inject(DialogService);
    const confirmSpy = vi.spyOn(dialogs, 'confirm').mockResolvedValue(true);
    const revokeBtns = Array.from(hostEl.querySelectorAll('button')).filter(b =>
      b.textContent?.includes('Revogar acesso')
    );
    expect(revokeBtns.length).toBe(1);
    (revokeBtns[0] as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(confirmSpy).toHaveBeenCalled();
    expect(fake.calls.removeMachine).toContain('dev-2');
    // The machine is gone, so its screen gives way to the list
    await fixture.whenStable();
    expect(router.url).not.toContain('machine=dev-2');
  });

  it('supports Slice 2 Hermes auto-bind in Devices: default new room-only session, existing-session warning, Approvals routing, Pause/Off, and mention check', async () => {
    const now = Date.now() - 60_000;
    const roomId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const identityId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const hermesAgent: HermesRemoteAgent = {
      identityId,
      name: 'HermesBot',
      model: null,
      roomId,
      roomTitle: 'Ops Room',
      memberId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      roomState: 'connected',
      state: 'unbound',
      bindingKind: null,
      session: null,
      approvalId: null,
      approvalKind: null,
      reason: null,
      error: null,
      canBind: true,
      canPause: false,
      canResume: false,
      canTurnOff: false,
      mention: {
        checkedAt: new Date(now).toISOString(),
        status: 'not-listening',
        handledCount: 0,
        lastMentionAt: null,
        lastHandledAt: null,
        lastWakeAt: null,
        lastExitCode: null,
      },
    };
    const fake = createFakeDevicesStore({
      machines: [
        {
          device: 'dev-hermes',
          sign: 's1',
          enc: 'e1',
          encVersion: 1,
          encSig: 'sig1',
          name: 'Studio Mac',
          platform: 'darwin',
          enrolledAt: now,
        },
      ],
      peers: [{ device: 'dev-hermes', online: true }],
      hellos: {
        'dev-hermes': {
          ok: true,
          machine: { name: 'Studio Mac', platform: 'darwin' },
          harnesses: [
            { harness: 'hermes', label: 'Hermes', detected: true, sessionsAvailable: true },
          ],
          capabilities: ['sessions', 'prompt', 'cancel', 'hermes-bind'],
          policy: { enabled: true, harnesses: ['hermes'] },
          trusted: true,
        },
      },
      sessions: {
        'dev-hermes:hermes': {
          harness: 'hermes',
          sessionsAvailable: true,
          truncated: false,
          sessions: [
            { id: '20261228_060000_ab12cd', title: 'Prior Hermes work', folder: 'ops', lastActiveAt: null },
          ],
        },
      },
      hermesAgents: {
        'dev-hermes': [hermesAgent],
      },
    });

    const { fixture, router, i18n } = await setup({ fakeStore: fake });
    await router.navigate(['/devices'], { queryParams: { machine: 'dev-hermes' } });
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('mr-hermes-auto-bind')).toBeTruthy();
    expect(hostEl.textContent).toContain('Hermes automatic replies');
    expect(hostEl.textContent).toContain('HermesBot');
    expect(hostEl.textContent).toContain('Ops Room');
    expect(hostEl.textContent).toContain('Not enabled');

    // Open bind chooser -> defaults to new room-only session, switching to existing shows transcript warning.
    const enableBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Enable automatic replies'
    ) as HTMLButtonElement;
    enableBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();

    const radios = Array.from(hostEl.querySelectorAll<HTMLInputElement>('mr-hermes-auto-bind input[type="radio"]'));
    expect(radios.length).toBe(2);
    expect(radios[0].checked).toBe(true);
    expect(radios[1].checked).toBe(false);

    // Switch to existing session -> displays explicit prior-transcript warning.
    radios[1].click();
    radios[1].dispatchEvent(new Event('change'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('prior transcript available');

    // Switch back to recommended new room-only session and submit to Approvals.
    radios[0].click();
    radios[0].dispatchEvent(new Event('change'));
    fixture.detectChanges();
    await fixture.whenStable();
    const submitBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Send to Approvals'
    ) as HTMLButtonElement;
    submitBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fake.calls.requestHermesBind).toEqual([
      { machineDevice: 'dev-hermes', req: { roomId, identityId, mode: 'new' } },
    ]);
    expect(hostEl.textContent).toContain('Awaiting approval');
    expect(hostEl.textContent).toContain('Studio Mac');

    // Simulate machine moving to Ready -> Pause, Turn off, and Check mention work cleanly.
    fake.signals.hermesAgents.set({
      'dev-hermes': [
        {
          ...hermesAgent,
          state: 'ready',
          bindingKind: 'new',
          canBind: false,
          canPause: true,
          canTurnOff: true,
        },
      ],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Ready');

    const checkBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Check mention'
    ) as HTMLButtonElement;
    checkBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fake.calls.controlHermesAgent).toContainEqual({
      machineDevice: 'dev-hermes',
      req: { roomId, identityId, action: 'check' },
    });
    expect(hostEl.textContent).toContain('Mention handled (2)');

    const pauseBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Pause'
    ) as HTMLButtonElement;
    pauseBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Paused');

    const offBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Turn off'
    ) as HTMLButtonElement;
    offBtn.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Off');

    // Localized pt-BR rendering.
    await i18n.setLang('pt-BR');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(hostEl.textContent).toContain('Respostas automáticas do Hermes');
  });
});
