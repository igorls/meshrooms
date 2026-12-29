import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { LocalAgents, type LocalAgent } from './local-agents';

@Component({
  imports: [LocalAgents],
  template: `<mr-local-agents roomId="room-1" selfName="Alice" [active]="active()" />`,
})
class LocalAgentsHost {
  readonly active = signal(true);
}

describe('mr-local-agents', () => {
  function createMockLocalPlane(agents: LocalAgent[] = []) {
    const listSpy = vi.fn(async () => ({ agents, approvalsWaiting: 0 }));
    const harnessesSpy = vi.fn(async () => [
      { harness: 'claude' as const, label: 'Claude Code', detected: true, sessionsAvailable: true },
      { harness: 'codex' as const, label: 'Codex', detected: true, sessionsAvailable: true },
    ]);
    const bindSpy = vi.fn(async () => ({ state: 'bound' as const }));
    const unbindSpy = vi.fn(async () => ({ wakes: 'off' }));
    const removeSpy = vi.fn(async () => {});

    const plane = {
      isLocal: true,
      label: 'local',
      localAgents: {
        list: listSpy,
        harnesses: harnessesSpy,
        sessions: vi.fn(async () => ({ harness: 'claude' as const, sessionsAvailable: true, truncated: false, sessions: [] })),
        create: vi.fn(async (input: { name: string; harness: 'claude' }) => ({
          id: 'id-new',
          name: input.name,
          harness: input.harness,
          label: 'Claude Code',
          model: null,
          custom: false,
          createdAt: new Date().toISOString(),
          rooms: [],
        })),
        remove: removeSpy,
        putIntoRoom: vi.fn(async () => ({ state: 'connected' as const })),
        bind: bindSpy,
        unbind: unbindSpy,
      },
      events: () => () => {},
    } as unknown as DataPlane;

    return { plane, listSpy, harnessesSpy, bindSpy, unbindSpy, removeSpy };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls at 4s normal and 1.5s fast only when active and stops when inactive', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const agent: LocalAgent = {
      id: 'id-1',
      name: 'Ada',
      harness: 'claude',
      label: 'Claude Code',
      model: null,
      custom: false,
      createdAt: '2026-11-28T10:00:00Z',
      rooms: [
        {
          roomId: 'room-1',
          title: 'Alpha',
          memberId: 'mem-1',
          state: 'connected',
          runner: 'alive',
          binding: { wakes: 'unbound', state: 'starting' },
        },
      ],
    };
    const { plane, listSpy } = createMockLocalPlane([agent]);

    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'local']);

    const fixture = TestBed.createComponent(LocalAgentsHost);
    await fixture.whenStable();
    await Promise.resolve();

    const initialCalls = listSpy.mock.calls.length;
    expect(initialCalls).toBeGreaterThanOrEqual(1);

    // Starting agent triggers fast 1.5s polling (~every 2s clock tick).
    await vi.advanceTimersByTimeAsync(2_200);
    await fixture.whenStable();
    expect(listSpy.mock.calls.length).toBeGreaterThan(initialCalls);

    // Turning inactive halts polling completely.
    fixture.componentInstance.active.set(false);
    await fixture.whenStable();
    const afterInactive = listSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    await fixture.whenStable();
    expect(listSpy.mock.calls.length).toBe(afterInactive);
  });

  it('shares earlier messages with an added agent only when the host ticks it', async () => {
    const agent: LocalAgent = {
      id: 'id-1', name: 'Ada', harness: 'claude', label: 'Claude Code', model: null, custom: false, createdAt: '2026-11-28T10:00:00Z', rooms: [],
    };
    const { plane } = createMockLocalPlane([agent]);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'local']);
    const fixture = TestBed.createComponent(LocalAgents);
    fixture.componentRef.setInput('roomId', 'room-1');
    fixture.componentRef.setInput('offerHistory', true);
    await fixture.whenStable();
    await Promise.resolve();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const tick = el.querySelector<HTMLInputElement>('[data-local-agents-share-history] input')!;
    expect(tick.checked).toBe(false);
    expect(el.querySelector('[data-local-agents-share]')).toBeNull();
    const add = async () => {
      Array.from(el.querySelectorAll<HTMLButtonElement>('li button')).find(b => /add to|put into/i.test(b.textContent ?? ''))!.click();
      await fixture.whenStable();
    };
    await add();
    tick.click();
    await fixture.whenStable();
    await add();
    expect(vi.mocked(plane.localAgents!).putIntoRoom.mock.calls).toEqual([
      ['room-1', 'id-1', { workspace: false, history: false }],
      ['room-1', 'id-1', { workspace: false, history: true }],
    ]);
  });

  it('binds/unbinds using room memberId and uses inline confirmation for agent deletion', async () => {
    const agent: LocalAgent = {
      id: 'id-1',
      name: 'Ada',
      harness: 'claude',
      label: 'Claude Code',
      model: null,
      custom: false,
      createdAt: '2026-11-28T10:00:00Z',
      rooms: [
        {
          roomId: 'room-1',
          title: 'Alpha',
          memberId: 'mem-1',
          state: 'connected',
          runner: 'alive',
          binding: { wakes: 'on', kind: 'new', state: 'bound' },
        },
      ],
    };
    const { plane, unbindSpy, removeSpy } = createMockLocalPlane([agent]);

    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'local']);

    const fixture = TestBed.createComponent(LocalAgentsHost);
    await fixture.whenStable();
    await Promise.resolve();
    await fixture.whenStable();

    // The agent's app is named in its badge, after its mark
    const badge = (fixture.nativeElement as HTMLElement).querySelector('.mr-local-agent__badge');
    expect(badge?.querySelector('svg[data-agent-mark]')?.getAttribute('data-agent-mark')).toBe('claude');
    expect(badge?.textContent).toContain('Claude Code');

    const stopBtn = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b =>
      b.textContent?.includes('Stop waking')
    );
    expect(stopBtn).toBeTruthy();
    stopBtn!.click();
    await fixture.whenStable();
    expect(unbindSpy).toHaveBeenCalledWith('room-1', 'mem-1');

    const delBtn = Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(b =>
      b.textContent?.trim() === 'Delete'
    );
    delBtn!.click();
    await fixture.whenStable();

    const confirmBtn = fixture.nativeElement.querySelector('mr-inline-confirm button.mr-btn--danger') as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    confirmBtn.click();
    await fixture.whenStable();
    expect(removeSpy).toHaveBeenCalledWith('id-1');
  });
});
