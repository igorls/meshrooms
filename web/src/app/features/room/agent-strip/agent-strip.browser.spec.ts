import { Component, type Type, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { page } from 'vitest/browser';
import type { ActivityRecord } from '@domain/browser/activity';
import type { BrowserDevice, BrowserMember } from '@domain/browser/protocol';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { AgentStrip, type AgentMessageSummary } from './agent-strip';

@Component({
  imports: [AgentStrip],
  template: `
    <div class="host-box">
      <mr-agent-strip
        [agents]="agents"
        [activity]="activity"
        [connected]="['d-1']"
        [devices]="devices"
        [members]="agents"
        mapLabel="Room map"
        [hasAgentMessages]="true"
        [compact]="compact()"
        [(timelineZoom)]="zoom"
        (openMesh)="meshOpened = meshOpened + 1"
      />
    </div>
  `,
})
class AgentStripBrowserHost {
  readonly compact = signal(false);
  readonly zoom = signal<TimelineZoom>('focused');
  meshOpened = 0;

  readonly agents: readonly BrowserMember[] = [
    { id: 'a-1', name: 'Ada', role: 'agent', operatorId: 'm-you', harness: 'claude' },
    { id: 'a-2', name: 'Grace', role: 'agent', operatorId: 'm-you', harness: 'codex' },
  ];
  readonly devices: readonly BrowserDevice[] = [
    { id: 'd-1', memberId: 'a-1', label: 'cli', publicKey: 'pk-1', admittedAt: Date.now() - 10_000 },
  ];
  readonly activity: Readonly<Record<string, ActivityRecord>> = {
    'd-1': { state: 'working', since: Date.now() - 30_000, heartbeat: Date.now(), on: {}, receivedAt: Date.now() },
  };
}

/** A busy room: three people running ten agents, four of them working and replying to the viewer, one offline. */
const BUSY: readonly [name: string, operator: string, state: 'working' | 'idle' | 'offline'][] = [
  ['Pine Build Engineer', 'p-nora', 'working'],
  ['Kiwi Release Engineer', 'p-val', 'working'],
  ['Ivy', 'p-nora', 'working'],
  ['Marlow', 'p-nora', 'working'],
  ['Harbor UI Designer', 'p-val', 'idle'],
  ['Copilot', 'p-nora', 'idle'],
  ['Payments Integrator', 'p-cu', 'idle'],
  ['Codex Reviewer', 'p-cu', 'idle'],
  ['Hermes', 'p-val', 'idle'],
  ['Grok Scout', 'p-cu', 'offline'],
];

function busyActivity(working: boolean): Record<string, ActivityRecord> {
  const now = Date.now();
  return Object.fromEntries(
    BUSY.flatMap(([, , state], i) =>
      state === 'offline'
        ? []
        : [
            [
              `d-${String(i)}`,
              {
                state: working ? state : 'idle',
                since: now - 30_000 * (i + 1),
                heartbeat: now,
                on: working && state === 'working' ? { messages: ['m-1'] } : {},
                receivedAt: now,
              } satisfies ActivityRecord,
            ],
          ]
    )
  );
}

@Component({
  imports: [AgentStrip],
  template: `
    <div class="busy-box">
      <mr-agent-strip
        [agents]="agents"
        [activity]="activity()"
        [connected]="connected"
        [devices]="devices"
        [members]="people"
        [messages]="messages"
        viewerId="p-nora"
        mapLabel="Room map"
        [hasAgentMessages]="true"
        [compact]="compact()"
        [(timelineZoom)]="zoom"
      />
    </div>
  `,
})
class BusyStripHost {
  readonly compact = signal(false);
  readonly zoom = signal<TimelineZoom>('focused');
  readonly activity = signal(busyActivity(true));
  readonly people: readonly BrowserMember[] = [
    { id: 'p-nora', name: 'Nora', role: 'human' },
    { id: 'p-val', name: 'Valentina', role: 'human' },
    { id: 'p-cu', name: 'Carla', role: 'human' },
  ];
  readonly agents: readonly BrowserMember[] = BUSY.map(([name, operatorId], i) => ({
    id: `a-${String(i)}`,
    name,
    role: 'agent',
    operatorId,
    harness: 'claude',
  }));
  readonly devices: readonly BrowserDevice[] = BUSY.map((_, i) => ({
    id: `d-${String(i)}`,
    memberId: `a-${String(i)}`,
    label: 'cli',
    publicKey: `pk-${String(i)}`,
    admittedAt: Date.now() - 10_000,
  }));
  readonly connected = BUSY.flatMap(([, , state], i) => (state === 'offline' ? [] : [`d-${String(i)}`]));
  readonly messages: readonly AgentMessageSummary[] = [{ id: 'm-1', memberId: 'p-nora', at: Date.now() - 5000 }];
}

/** Until the strip has stepped down to the form that fits: each step is measured after the frame before it. */
async function settle(fixture: { whenStable(): Promise<unknown> }): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await fixture.whenStable();
    // A couple of frames, the way the timeline spec waits (an empty animation's end).
    await new Promise<void>(resolve => {
      document.body.animate([], { duration: 40 }).onfinish = () => {
        resolve();
      };
    });
  }
}

describe('mr-agent-strip (browser)', () => {
  async function setup() {
    return setupWith(AgentStripBrowserHost);
  }

  async function setupWith<T>(host: Type<T>) {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(host);
    await fixture.whenStable();
    return fixture;
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('renders visible single-row strip with accessible stack button in light, dark, and compact modes', async () => {
    const fixture = await setup();
    const box = fixture.nativeElement.querySelector('.host-box') as HTMLElement;
    box.style.maxInlineSize = '960px';
    const hostEl = fixture.nativeElement.querySelector('mr-agent-strip') as HTMLElement;
    const strip = fixture.nativeElement.querySelector('.mr-agent-strip') as HTMLElement;
    expect(getComputedStyle(strip).display).not.toBe('none');
    expect(strip.getBoundingClientRect().height).toBeGreaterThan(28);

    document.documentElement.setAttribute('data-theme', 'dark');
    box.style.maxInlineSize = '560px';
    fixture.componentInstance.compact.set(true);
    await fixture.whenStable();

    expect(hostEl.classList.contains('is-compact')).toBe(true);
    expect(getComputedStyle(strip).display).not.toBe('none');
    const stack = fixture.nativeElement.querySelector('button.mr-agent-strip__roster') as HTMLButtonElement;
    expect(stack.getAttribute('aria-label')).toContain('Show the mesh');
    stack.focus();
    expect(document.activeElement).toBe(stack);
    stack.click();
    await fixture.whenStable();
    expect(fixture.componentInstance.meshOpened).toBe(1);
  });

  it('fits the map next to the roster and zoom on narrow phones', async () => {
    const fixture = await setupWith(BusyStripHost);
    const box = fixture.nativeElement.querySelector('.busy-box') as HTMLElement;
    fixture.componentInstance.compact.set(true);
    for (const width of [390, 360, 320]) {
      box.style.inlineSize = String(width) + 'px';
      await settle(fixture);
      const strip = box.querySelector<HTMLElement>('.mr-agent-strip')!;
      expect(strip.scrollWidth, String(width)).toBeLessThanOrEqual(strip.clientWidth + 1);
    }
  });

  it('keeps a busy roster in one row with nothing overlapping, at every width', async () => {
    await page.viewport(1100, 300);
    const fixture = await setupWith(BusyStripHost);
    const box = fixture.nativeElement.querySelector('.busy-box') as HTMLElement;
    const rect = (selector: string) => (box.querySelector(selector) as HTMLElement).getBoundingClientRect();

    for (const working of [true, false]) {
      fixture.componentInstance.activity.set(busyActivity(working));
      for (const width of [1000, 860, 700]) {
        box.style.inlineSize = `${String(width)}px`;
        await settle(fixture);
        const where = `${working ? 'four working' : 'none working'} at ${String(width)}px`;
        const pill = rect('.mr-agent-strip__pill');
        const zoom = rect('mr-zoom-switch');
        // Every person and agent drawn stays inside the pill, and the pill ends before the switch begins.
        const faces = [...box.querySelectorAll<HTMLElement>('.mr-agent-strip__cluster, .mr-agent-strip__more')];
        expect(faces.length, where).toBeGreaterThan(0);
        expect(Math.max(...faces.map(f => f.getBoundingClientRect().right)), where).toBeLessThanOrEqual(pill.right + 1);
        const map = rect('.room-map-button');
        expect(pill.right, where).toBeLessThanOrEqual(map.left + 1);
        expect(map.right, where).toBeLessThanOrEqual(zoom.left + 1);
        expect(zoom.right, where).toBeLessThanOrEqual(rect('.mr-agent-strip').right + 1);
        if (working) {
          // At least one working agent's card shows whole, and the cards end before the pill begins.
          const lane = rect('.mr-agent-strip__lane');
          const first = rect('mr-agent-card');
          expect(first.right, where).toBeLessThanOrEqual(lane.right + 1);
          expect(lane.right, where).toBeLessThanOrEqual(pill.left + 1);
        }
      }
    }
    // Roomy and quiet, each person's agents show as faces.
    box.style.inlineSize = '1000px';
    await settle(fixture);
    expect(box.querySelectorAll('.mr-agent-strip__face').length).toBeGreaterThan(0);
    expect(box.querySelectorAll('.mr-agent-strip__app svg').length).toBeGreaterThan(0);
  });
});
