import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { ActivityRecord } from '@domain/browser/activity';
import type { BrowserDevice, BrowserMember } from '@domain/browser/protocol';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { AgentStrip } from './agent-strip';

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

describe('mr-agent-strip (browser)', () => {
  async function setup() {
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
    const fixture = TestBed.createComponent(AgentStripBrowserHost);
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
});
