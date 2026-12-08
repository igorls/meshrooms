import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { AgentAppListing, CodexDelivery } from '@domain/browser/agent-app-listing';
import enCommon from '../../../i18n/en/common.json';
import enDevices from '../../../i18n/en/devices.json';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { AgentAppsPage } from './agent-apps-page';
import type { HarnessId, HarnessScan, LocalAgent, SessionListing } from './agent-apps.model';

interface LocalFixture {
  readonly harnesses?: readonly HarnessScan[];
  readonly localAgents?: readonly LocalAgent[];
  readonly localSessions?: Readonly<Partial<Record<HarnessId, SessionListing>>>;
  readonly agentApps?: AgentAppListing;
}

@Component({ template: '' })
class RoomsStub {}

describe('AgentAppsPage', () => {
  async function setup(options: LocalFixture) {
    const configuredCalls: Array<{ harness: HarnessId; enabled: boolean; codexDelivery?: CodexDelivery }> = [];
    const resolvedCalls: Array<{ id: string; action: 'received' | 'retry' }> = [];
    const sessionCalls: HarnessId[] = [];

    const fakePlane: Partial<DataPlane> = {
      isLocal: true,
      label: 'Test plane',
      health: async () => ({}),
      // The page's tab bar reads the rooms' store, which listens to the plane.
      events: () => () => undefined,
      setVisibility: () => undefined,
      localAgents: {
        list: async () => ({ agents: [...(options.localAgents ?? [])], approvalsWaiting: 0 }),
        harnesses: async () => [...(options.harnesses ?? [])],
        sessions: async harness => {
          sessionCalls.push(harness);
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
      },
      agentApps: {
        apps: async () => options.agentApps ?? { apps: [], deliveries: [] },
        deliveries: async () => options.agentApps?.deliveries ?? [],
        configureApp: async (harness, pref) => {
          configuredCalls.push({ harness, ...pref });
        },
        resolveDelivery: async (id, action) => {
          resolvedCalls.push({ id, action });
        },
      },
    };

    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async (_lang, ns) =>
            (ns === 'devices' ? enDevices : enCommon) as unknown as Record<string, unknown>,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: fakePlane },
        provideRouter([
          { path: 'rooms', component: RoomsStub },
          { path: 'r/:id', component: RoomsStub },
          { path: 'agent-apps', component: AgentAppsPage },
        ]),
        provideLocationMocks(),
      ],
    });

    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'devices']);
    const fixture = TestBed.createComponent(AgentAppsPage);
    return { fixture, configuredCalls, resolvedCalls, sessionCalls };
  }

  it('lists the agent apps, keeps each app\'s sessions folded until asked, and resolves a delivery', async () => {
    const nowIso = new Date().toISOString();
    const { fixture, configuredCalls, resolvedCalls, sessionCalls } = await setup({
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

    await fixture.whenStable();
    const hostEl = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => {
      TestBed.tick();
      expect(hostEl.textContent).toContain('Desktop available');
    });

    expect(hostEl.querySelector('select')).toBeNull();
    expect(hostEl.querySelector('h1')?.textContent).toContain('Agent apps');
    expect(hostEl.textContent).toContain('Check these deliveries');

    // The delivery that needs a decision comes before the apps
    const review = hostEl.querySelector('#mr-delivery-review-heading') as HTMLElement;
    const firstApp = hostEl.querySelector('mr-agent-app-card') as HTMLElement;
    expect(review.compareDocumentPosition(firstApp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Sessions are not read until an app's sessions fold is opened
    expect(sessionCalls).toEqual([]);
    expect(hostEl.textContent).not.toContain('Ship devices page');
    const claude = hostEl.querySelector('article[aria-labelledby="mr-app-claude"]') as HTMLElement;
    // Each app shows its brand mark, drawn from path data
    expect(claude.querySelectorAll('svg.mr-agent-app__mark path').length).toBeGreaterThan(0);
    const codex = hostEl.querySelector('article[aria-labelledby="mr-app-codex"]') as HTMLElement;
    const codexFill = codex.querySelector('svg.mr-agent-app__mark path[fill^="url("]')?.getAttribute('fill') ?? '';
    const gradientId = /^url\(#(.+)\)$/.exec(codexFill)?.[1] ?? '';
    expect(codex.querySelector(`linearGradient[id="${gradientId}"]`)).toBeTruthy();
    const folds = Array.from(claude.querySelectorAll('details'));
    const sessionsFold = folds.find(d => d.querySelector('summary')?.textContent?.trim() === 'Sessions on this computer');
    expect(sessionsFold).toBeTruthy();
    (sessionsFold as HTMLDetailsElement).open = true;
    await vi.waitFor(() => {
      TestBed.tick();
      expect(hostEl.textContent).toContain('Ship devices page');
    });
    expect(sessionCalls).toEqual(['claude']);
    expect(hostEl.textContent).toContain('Release Room');

    // Toggle Claude Code enabled checkbox
    const claudeCheckbox = claude.querySelector('input[type="checkbox"]') as HTMLInputElement;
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

  describe('closing', () => {
    async function openAgentApps(from: string | null) {
      await setup({});
      const harness = await RouterTestingHarness.create();
      if (from) await harness.navigateByUrl(from);
      await harness.navigateByUrl('/agent-apps', AgentAppsPage);
      const closeButton = harness.routeNativeElement?.querySelector('.mr-agent-apps__close') as HTMLButtonElement;
      return { harness, router: TestBed.inject(Router), location: TestBed.inject(Location), closeButton };
    }

    it('steps back to the room it was opened from', async () => {
      const { router, location, closeButton } = await openAgentApps('/r/room-1?thread=t-9');
      expect(closeButton.getAttribute('aria-label')).toBe('Close');
      // Back in history, not a new entry: the browser's own Back then never returns here
      const back = vi.spyOn(location, 'back').mockImplementation(() => undefined);
      const navigate = vi.spyOn(router, 'navigateByUrl');
      closeButton.click();
      expect(back).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('goes to the rooms list when opened directly', async () => {
      const { router, location, closeButton } = await openAgentApps(null);
      const back = vi.spyOn(location, 'back');
      closeButton.click();
      await vi.waitFor(() => expect(router.url).toBe('/rooms'));
      expect(back).not.toHaveBeenCalled();
    });

    it('closes on Escape, but not while a field has it', async () => {
      const { harness, location } = await openAgentApps('/rooms');
      const back = vi.spyOn(location, 'back').mockImplementation(() => undefined);
      const field = document.createElement('input');
      harness.routeNativeElement?.appendChild(field);
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(back).not.toHaveBeenCalled();
      field.remove();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(back).toHaveBeenCalledTimes(1);
    });
  });
});
