import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterOutlet, provideRouter, withComponentInputBinding } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { AgentAppListing, CodexDelivery } from '@domain/browser/agent-app-listing';
import type { ControlPeer, ControlState } from '@domain/browser/control-client';
import type { HarnessId, HarnessScan, LocalAgent, SessionListing } from './devices.model';
import enCommon from '../../../i18n/en/common.json';
import ptBrCommon from '../../../i18n/pt-BR/common.json';
import enDevices from '../../../i18n/en/devices.json';
import ptBrDevices from '../../../i18n/pt-BR/devices.json';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import type { RemoteTurnRecord } from '../../state/devices/control-storage';
import {
  DevicesStore,
  type ActiveEnrolment,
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
  turns?: Readonly<Record<string, readonly RemoteTurnRecord[]>>;
} = {}) {
  const machines = signal(options.machines ?? []);
  const peers = signal<readonly ControlPeer[]>(options.peers ?? []);
  const offers = signal<readonly string[]>(options.offers ?? []);
  const connectionState = signal<ControlState>('ready');
  const hellos = signal<Readonly<Record<string, MachineHello>>>(options.hellos ?? {});
  const sessions = signal<Readonly<Record<string, SessionListing>>>(options.sessions ?? {});
  const turns = signal<Readonly<Record<string, readonly RemoteTurnRecord[]>>>(options.turns ?? {});
  const enrolment = signal<ActiveEnrolment | null>(null);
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
    turns: turns.asReadonly(),
    enrolment: enrolment.asReadonly(),
    busy: busy.asReadonly(),
    error: error.asReadonly(),
    supported: supported.asReadonly(),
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
        url: ['meshrooms', `//control?v=1&origin=${encodeURIComponent(origin)}&name=${encodeURIComponent(browserName)}`].join(':'),
        words: 'amber cedar falcon maple river',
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

  return { store, signals: { machines, peers, offers, connectionState, hellos, sessions, turns, enrolment, error }, calls };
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

  async function setup(options: {
    isLocal?: boolean;
    fakeStore?: ReturnType<typeof createFakeDevicesStore>;
    agentApps?: AgentAppListing;
    harnesses?: readonly HarnessScan[];
    localAgents?: readonly LocalAgent[];
    localSessions?: Readonly<Partial<Record<HarnessId, SessionListing>>>;
  } = {}) {
    const fakeStore = options.fakeStore ?? createFakeDevicesStore();
    const configuredCalls: Array<{ harness: HarnessId; enabled: boolean; codexDelivery?: CodexDelivery }> = [];
    const resolvedCalls: Array<{ id: string; action: 'received' | 'retry' }> = [];
    const localSessionCalls: HarnessId[] = [];

    const fakePlane: Partial<DataPlane> = {
      isLocal: options.isLocal ?? false,
      label: 'Test plane',
      health: async () => ({}),
      control: options.isLocal ? undefined : ({} as DataPlane['control']),
      localAgents: options.isLocal
        ? {
            list: async () => ({ agents: [...(options.localAgents ?? [])], approvalsWaiting: 0 }),
            harnesses: async () => options.harnesses ?? [],
            sessions: async harness => {
              localSessionCalls.push(harness);
              return (
                options.localSessions?.[harness] ?? {
                  harness,
                  sessionsAvailable: true,
                  truncated: false,
                  sessions: [],
                }
              );
            },
            create: async () => ({}) as never,
            remove: async () => undefined,
            putIntoRoom: async () => ({ state: 'connected' }),
            bind: async () => ({ state: 'bound' }),
            unbind: async () => ({ wakes: 'off' }),
          }
        : undefined,
      agentApps: options.isLocal
        ? {
            apps: async () => options.agentApps ?? { apps: [], deliveries: [] },
            deliveries: async () => options.agentApps?.deliveries ?? [],
            configureApp: async (harness, pref) => {
              configuredCalls.push({ harness, ...pref });
            },
            resolveDelivery: async (id, action) => {
              resolvedCalls.push({ id, action });
            },
          }
        : undefined,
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
    return { fixture, router, i18n, fakeStore, configuredCalls, resolvedCalls, localSessionCalls };
  }

  it('renders linked machines, offers, deep-linked session pane, prompt/cancel, and pt-BR switching', async () => {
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
    await router.navigate(['/devices'], {
      queryParams: { machine: 'dev-1', session: 'sess-1' },
    });
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('select')).toBeNull();
    expect(hostEl.textContent).toContain('Studio Mac');
    expect(hostEl.textContent).toContain('Build Box');
    expect(hostEl.textContent).toContain('offer-999');
    expect(hostEl.textContent).toContain('Control this machine');
    expect(hostEl.textContent).toContain('Approval required on machine');
    expect(hostEl.textContent).toContain('Refactor auth flow');
    expect(hostEl.textContent).toContain('/srv/work/auth');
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
    expect(hostEl.textContent).toContain('Dispositivos');
    expect(hostEl.textContent).toContain('Máquinas vinculadas');
    expect(hostEl.textContent).toContain('Enviar comando');

    // Revoke via DialogService.confirm
    const dialogs = TestBed.inject(DialogService);
    const confirmSpy = vi.spyOn(dialogs, 'confirm').mockResolvedValue(true);
    const revokeBtns = Array.from(hostEl.querySelectorAll('button')).filter(b =>
      b.textContent?.includes('Revogar acesso')
    );
    (revokeBtns[1] as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(confirmSpy).toHaveBeenCalled();
    expect(fake.calls.removeMachine).toContain('dev-2');
  });

  it('folds local agent apps, delivery recovery, and local session list when DATA_PLANE.isLocal is true', async () => {
    const nowIso = new Date().toISOString();
    const { fixture, router, configuredCalls, resolvedCalls } = await setup({
      isLocal: true,
      harnesses: [
        { harness: 'claude', label: 'Claude Code', detected: true, version: '2.1.0', sessionsAvailable: true },
        { harness: 'codex', label: 'Codex', detected: true, version: '0.9.0', sessionsAvailable: true },
      ],
      localAgents: [
        {
          id: 'ag-1',
          name: 'Architect',
          harness: 'claude',
          label: 'Claude Code',
          model: null,
          custom: false,
          createdAt: nowIso,
          rooms: [
            {
              roomId: 'room-abc',
              title: 'Release Room',
              memberId: 'mem-1',
              state: 'connected',
              runner: 'alive',
              binding: { wakes: 'on', session: 'local-sess-1' },
            },
          ],
        },
      ],
      localSessions: {
        claude: {
          harness: 'claude',
          sessionsAvailable: true,
          truncated: false,
          sessions: [
            {
              id: 'local-sess-1',
              title: 'Ship devices page',
              folder: '/repo/meshrooms',
              lastActiveAt: nowIso,
            },
          ],
        },
      },
      agentApps: {
        apps: [
          {
            id: 'codex',
            label: 'Codex',
            description: 'Existing desktop chat integration',
            delivery: 'Existing desktop chat',
            setup: 'Open Codex',
            enabled: true,
            codexDelivery: 'desktop',
            desktop: { available: true, protocol: 1 },
          },
          {
            id: 'claude',
            label: 'Claude Code',
            description: 'Claude CLI integration',
            delivery: 'Bound session wake',
            setup: 'Install Claude Code',
            enabled: true,
            scan: { harness: 'claude', label: 'Claude Code', detected: true, version: '2.1.0', sessionsAvailable: true },
          },
        ],
        deliveries: [
          {
            roomId: 'room-abc',
            title: 'Release Room',
            roomUrl: '/r/00000000-0000-0000-0000-000000000001',
            id: 'deliv-1',
            threadId: 'thread-77',
            state: 'uncertain',
            reason: 'Desktop connection closed before ack',
            createdAt: Date.now() - 30_000,
            acceptedAt: null,
            turnId: null,
            enabled: true,
            resolvedBy: null,
          },
        ],
      },
    });

    await router.navigate(['/devices']);
    await fixture.whenStable();
    await vi.waitFor(() => {
      TestBed.tick();
      expect(fixture.nativeElement.textContent).toContain('Ship devices page');
    });

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('select')).toBeNull();
    expect(hostEl.textContent).toContain('Local harnesses & sessions');
    expect(hostEl.textContent).toContain('Ship devices page');
    expect(hostEl.textContent).toContain('Release Room');
    expect(hostEl.textContent).toContain('Check these deliveries');
    expect(hostEl.textContent).toContain('Desktop available');

    // Toggle Claude Code enabled checkbox
    const claudeCheckbox = hostEl.querySelector(
      'article[aria-labelledby="mr-app-claude"] input[type="checkbox"]'
    ) as HTMLInputElement;
    claudeCheckbox.click();
    await fixture.whenStable();
    expect(configuredCalls).toContainEqual({ harness: 'claude', enabled: false });

    // Resolve uncertain delivery with inline confirm
    const markBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Mark received'
    ) as HTMLButtonElement;
    markBtn.click();
    await fixture.whenStable();

    const confirmBtn = Array.from(hostEl.querySelectorAll('button')).find(
      b => b.textContent?.trim() === 'Confirm received'
    ) as HTMLButtonElement;
    confirmBtn.click();
    await fixture.whenStable();
    expect(resolvedCalls).toEqual([{ id: 'deliv-1', action: 'received' }]);
  });
});
