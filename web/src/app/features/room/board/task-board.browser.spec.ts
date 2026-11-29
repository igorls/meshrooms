import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { SelectHarness } from '../../../ui/select/select.harness';
import { TaskBoard } from './board';

const ROOM = '55555555-5555-4555-8555-555555555556';

describe('TaskBoard (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('filters by agent using custom themed mr-select past 6 agents (P-14, D15), has no native select, and passes light+dark axe', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Board Room', historyForNewcomers: true }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: () => Promise.resolve(undefined as never),
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [TaskBoard],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ROOM_ID, useValue: ROOM },
        RoomStore,
        BoardStore,
        PresenceStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);

    const now = Date.now();
    const agents = Array.from({ length: 7 }, (_, i) => ({
      id: `a-${String(i + 1)}`,
      name: `Worker ${String(i + 1)}`,
      role: 'agent' as const,
      operatorId: 'm-1',
    }));
    const tasks: Task[] = agents.map((a, i) => ({
      id: `t-${String(i + 1)}`,
      title: `Deliver ${a.name}`,
      notes: '',
      status: 'todo',
      assigneeId: a.id,
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: new Date(now - i * 1000).toISOString(),
      revision: 1,
    }));

    TestBed.inject(RoomStore).applyStatus(1, {
      title: 'Board Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }, ...agents],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });
    TestBed.inject(BoardStore).apply(1, { tasks, ops: [] });
    TestBed.inject(SidePanelStore).openTasks();

    const fixture = TestBed.createComponent(TaskBoard);
    const loader = TestbedHarnessEnvironment.loader(fixture);
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    expect(hostEl.querySelector('select')).toBeNull();
    expect(hostEl.querySelectorAll('li[mrTaskCard]').length).toBe(7);

    // Filter via mr-select for Worker 3 (2nd mr-select on board: [0] is Assign to, [1] is Agent filter)
    const selects = await loader.getAllHarnesses(SelectHarness);
    expect(selects.length).toBeGreaterThanOrEqual(2);
    await selects[1].selectByText('Worker 3 (1)');
    fixture.detectChanges();
    await fixture.whenStable();

    const cards = Array.from(hostEl.querySelectorAll('li[mrTaskCard] .mr-task-card__title')).map(
      el => el.textContent?.trim()
    );
    expect(cards).toEqual(['Deliver Worker 3']);

    // Light + dark axe clean
    const lightAxe = await axe.run(hostEl);
    expect(lightAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    document.documentElement.setAttribute('data-theme', 'dark');
    await Promise.all(document.getAnimations().map(a => a.finished));
    fixture.detectChanges();
    await fixture.whenStable();
    const darkAxe = await axe.run(hostEl);
    expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
  });
});
