import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { ActivityRecord } from '@domain/browser/activity';
import type { BrowserDevice, BrowserMember } from '@domain/browser/protocol';
import type { TimelineZoom } from '@domain/browser/work-stream';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { AgentStrip, type AgentMessageSummary } from './agent-strip';

@Component({
  imports: [AgentStrip],
  template: `
    <mr-agent-strip
      [agents]="agents()"
      [activity]="activity()"
      [connected]="connected()"
      [devices]="devices()"
      [tasks]="tasks()"
      [messages]="messages()"
      [members]="members()"
      [viewerId]="viewerId()"
      [hasAgentMessages]="hasAgentMessages()"
      [wakeLabels]="wakeLabels()"
      [compact]="compact()"
      [(timelineZoom)]="zoom"
      (openMesh)="meshClicks = meshClicks + 1"
      (openTask)="openedTasks.push($event)"
      (openMessage)="openedMessages.push($event)"
    />
  `,
})
class AgentStripHost {
  readonly agents = signal<readonly BrowserMember[]>([]);
  readonly activity = signal<Readonly<Record<string, ActivityRecord>>>({});
  readonly connected = signal<readonly string[]>([]);
  readonly devices = signal<readonly BrowserDevice[]>([]);
  readonly tasks = signal<readonly Task[]>([]);
  readonly messages = signal<readonly AgentMessageSummary[]>([]);
  readonly members = signal<readonly BrowserMember[]>([]);
  readonly viewerId = signal<string | undefined>('m-you');
  readonly hasAgentMessages = signal(true);
  readonly wakeLabels = signal<Readonly<Record<string, string>>>({});
  readonly compact = signal<boolean | undefined>(false);
  readonly zoom = signal<TimelineZoom>('focused');

  meshClicks = 0;
  readonly openedTasks: string[] = [];
  readonly openedMessages: string[] = [];
}

function makeAgent(id: string, name: string, operatorId = 'm-you'): BrowserMember {
  return { id, name, role: 'agent', operatorId, harness: 'codex' };
}

function makeDevice(id: string, memberId: string, label: string): BrowserDevice {
  return { id, memberId, label, publicKey: `pk-${id}`, admittedAt: Date.now() - 10_000 };
}

describe('mr-agent-strip', () => {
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
  });

  async function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(AgentStripHost);
    await fixture.whenStable();
    return fixture;
  }

  it('renders working cards only for actively working agents and opens tasks/messages on click', async () => {
    const fixture = await setup();
    const now = Date.now();
    const host = fixture.componentInstance;

    const a1 = makeAgent('a-1', 'Ada');
    const a2 = makeAgent('a-2', 'Grace');
    const a3 = makeAgent('a-3', 'Robin');
    host.agents.set([a1, a2, a3]);
    host.members.set([
      { id: 'm-you', name: 'Alice', role: 'human' },
      a1,
      a2,
      a3,
    ]);
    host.devices.set([
      makeDevice('d-1', 'a-1', 'agent-1'),
      makeDevice('d-2', 'a-2', 'agent-2'),
    ]);
    host.connected.set(['d-1', 'd-2']);
    host.tasks.set([
      {
        id: 't-1',
        title: 'Ship parser',
        notes: '',
        status: 'doing',
        assigneeId: 'a-1',
        createdBy: 'm-you',
        updatedBy: 'm-you',
        updatedAt: new Date(now - 5_000).toISOString(),
        revision: 1,
      },
    ]);
    host.activity.set({
      'd-1': { state: 'working', since: now - 60_000, heartbeat: now, on: { tasks: ['t-1'] }, receivedAt: now },
      'd-2': { state: 'idle', since: now - 120_000, heartbeat: now, receivedAt: now },
    });
    await fixture.whenStable();

    const cards = fixture.nativeElement.querySelectorAll('mr-agent-card');
    expect(cards.length).toBe(1);
    expect(cards[0].textContent).toContain('Ada');
    expect(cards[0].textContent).toContain('Ship parser');

    const taskBtn = cards[0].querySelector('button') as HTMLButtonElement;
    taskBtn.click();
    await fixture.whenStable();
    expect(host.openedTasks).toEqual(['t-1']);

    const stackBtn = fixture.nativeElement.querySelector('button.mr-agent-strip__roster') as HTMLButtonElement;
    expect(stackBtn).toBeTruthy();
    stackBtn.click();
    await fixture.whenStable();
    expect(host.meshClicks).toBe(1);
  });

  it('caps avatar stack at 5 visible faces plus overflow summary and toggles zoom switch', async () => {
    const fixture = await setup();
    const host = fixture.componentInstance;
    const seven = Array.from({ length: 7 }, (_, i) => makeAgent(`a-${String(i + 1)}`, `Bot ${String(i + 1)}`));
    host.agents.set(seven);
    host.members.set(seven);
    await fixture.whenStable();

    const faces = fixture.nativeElement.querySelectorAll('mr-avatar-stack mr-avatar');
    expect(faces.length).toBe(5);
    expect(fixture.nativeElement.querySelector('mr-avatar-stack')?.textContent).toContain('+2');

    const zoomButtons = fixture.nativeElement.querySelectorAll('mr-zoom-switch button');
    expect(zoomButtons.length).toBe(2);
    (zoomButtons[1] as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(host.zoom()).toBe('full');
  });

  it('stays rendered as compact single-row bar when compact is enabled', async () => {
    const fixture = await setup();
    const host = fixture.componentInstance;
    host.agents.set([makeAgent('a-1', 'Ada')]);
    host.compact.set(true);
    await fixture.whenStable();

    const hostEl = fixture.nativeElement.querySelector('mr-agent-strip') as HTMLElement;
    expect(hostEl).toBeTruthy();
    expect(hostEl.classList.contains('is-compact')).toBe(true);
    expect(fixture.nativeElement.querySelectorAll('mr-agent-card').length).toBe(0);
    expect(fixture.nativeElement.querySelector('button.mr-agent-strip__roster')).toBeTruthy();
  });
});
