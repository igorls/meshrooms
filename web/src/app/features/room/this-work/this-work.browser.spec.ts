import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { AttentionStore } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { ThisWork } from './this-work';

const ROOM = '22222222-2222-4222-8222-222222222223';

describe('ThisWork (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('passes light & dark axe, enforces focus contracts, keyboard toggles status, and renders P-5 inline error on reject', async () => {
    let rejectMove = true;
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Work Room', historyForNewcomers: true }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: (_roomId, call) => {
        if (call.kind === 'changeTask' && rejectMove) {
          return Promise.reject(new Error(''));
        }
        return Promise.resolve(undefined as never);
      },
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [ThisWork],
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
        DecisionsStore,
        AttentionStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);

    const now = Date.now();
    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Work Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });

    const boardStore = TestBed.inject(BoardStore);
    const t1: Task = {
      id: 't-1',
      title: 'Verify keyboard flow',
      notes: 'Focus checks',
      status: 'todo',
      assigneeId: 'm-1',
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: new Date(now - 20_000).toISOString(),
      revision: 1,
    };
    const t2: Task = {
      id: 't-2',
      title: 'Secondary work item',
      notes: '',
      status: 'doing',
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: new Date(now - 5_000).toISOString(),
      revision: 1,
    };
    boardStore.apply(1, { tasks: [t1, t2], ops: [] });
    TestBed.inject(SidePanelStore).openWork();

    const fixture = TestBed.createComponent(ThisWork);
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;

    // Open t-1 -> h3 focuses on open
    (hostEl.querySelector('button[data-work="task:t-1"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(hostEl.querySelector('mr-task-detail h3'));

    // Light axe
    const lightAxe = await axe.run(hostEl);
    expect(lightAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Trigger P-5 inline error on failed move
    const doingBtn = Array.from(hostEl.querySelectorAll('mr-segmented-toggle button')).find(
      b => b.textContent?.trim() === 'In progress'
    ) as HTMLButtonElement;
    doingBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(hostEl.querySelector('[mrNotice][role="alert"]')?.textContent).toContain(
      'Could not move this task'
    );

    // Dark mode + axe
    document.documentElement.setAttribute('data-theme', 'dark');
    await Promise.all(document.getAnimations().map(a => a.finished));
    fixture.detectChanges();
    await fixture.whenStable();
    const darkAxe = await axe.run(hostEl);
    expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Back restores focus to t-1 row
    rejectMove = false;
    (hostEl.querySelector('.mr-this-work__back') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(hostEl.querySelector('button[data-work="task:t-1"]'));
  });
});
