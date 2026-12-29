import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../state/prefs/side-panel-store';
import { BoardStore } from '../../state/room/board-store';
import { PresenceStore } from '../../state/room/presence-store';
import { ROOM_ID } from '../../state/room/room-context';
import { RoomStore } from '../../state/room/room-store';
import { TaskBoard } from '../room/board/board';
import { RoomsShell } from './rooms-shell';

const ROOM = '55555555-5555-4555-8555-555555555599';

function createStubPlane(): DataPlane {
  return {
    isLocal: false,
    label: 'Test plane',
    start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
    health: () => Promise.resolve({}),
    roomInfo: () => Promise.resolve({ title: 'Viewport Room', newcomers: 'since' as const }),
    roomOrigin: () => 'http://localhost',
    open: () => Promise.resolve(),
    close: () => Promise.resolve(),
    leave: () => undefined,
    forget: () => Promise.resolve([]),
    setView: () => undefined,
    page: () => Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: () => Promise.resolve({}),
    session: () => Promise.resolve(undefined as never),
    avatars: { acquire: () => '', release: () => undefined },
    livePort: () => Promise.resolve(new MessageChannel().port1),
    setVisibility: () => undefined,
    events: () => () => undefined,
  };
}

@Component({
  selector: 'mr-joined-viewport-host',
  imports: [RoomsShell, TaskBoard],
  styles:
    '.vp-workspace { display: flex; flex: 1 1 auto; min-block-size: 0; min-inline-size: 0; } .vp-conv { flex: 1 1 auto; min-block-size: 0; } .vp-tall { block-size: 2400px; }',
  template: `
    <mr-rooms-shell [joined]="joined()" [openRoomId]="roomId" roomTitle="Viewport Room">
      @if (joined()) {
        <div class="vp-workspace">
          <div class="vp-conv"></div>
          <mr-task-board [open]="true" [highlight]="highlight()" />
        </div>
      } @else {
        <div class="vp-tall">Standalone tall page</div>
      }
    </mr-rooms-shell>
  `,
})
class JoinedViewportHost {
  readonly roomId = ROOM;
  readonly joined = signal(true);
  readonly highlight = signal<string | undefined>(undefined);
}

describe('RoomsShell outer viewport scroll lock (browser mode)', () => {
  afterEach(() => {
    window.scrollTo(0, 0);
  });

  it('keeps documentElement.scrollHeight <= innerHeight and window.scrollY === 0 inside a joined room with many tasks, issue chips, highlight, and tooltips, while inner board scrolls cleanly', async () => {
    TestBed.configureTestingModule({
      imports: [JoinedViewportHost],
      providers: [
        provideRouter([]),
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: createStubPlane() },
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
    const tasks: Task[] = Array.from({ length: 24 }, (_, i) => ({
      id: `t-${String(i + 1)}`,
      title: `Task ${String(i + 1)}: verify outer document never stretches past viewport`,
      notes: '',
      status: 'todo',
      issue: `https://github.com/org/repo/issues/${String(100 + i)}`,
      createdBy: 'm-1',
      updatedBy: 'm-1',
      updatedAt: new Date(now - i * 1000).toISOString(),
      revision: 1,
    }));

    TestBed.inject(RoomStore).applyStatus(1, {
      title: 'Viewport Room',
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
      repositories: ['org/repo'],
      claims: [],
      agentInvites: [],
    });
    TestBed.inject(BoardStore).apply(1, { tasks, ops: [] });
    TestBed.inject(SidePanelStore).openTasks();

    const fixture = TestBed.createComponent(JoinedViewportHost);
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    const shell = hostEl.querySelector<HTMLElement>('mr-rooms-shell');
    const aside = hostEl.querySelector<HTMLElement>('.mr-task-board__aside');
    expect(shell).toBeTruthy();
    expect(aside).toBeTruthy();

    // Inner board genuinely overflows vertically, while the outer document never stretches past innerHeight.
    expect(aside!.scrollHeight).toBeGreaterThan(aside!.clientHeight);
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight);
    expect(window.scrollY).toBe(0);

    // Highlighting the last card scrolls the inner task board, never the window or shell.
    fixture.componentInstance.highlight.set('t-24');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(aside!.scrollTop).toBeGreaterThan(0);
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight);
    expect(window.scrollY).toBe(0);
    expect(shell!.scrollTop).toBe(0);

    // Trigger a tooltip on an issue chip and verify CDK AriaDescriber + tooltip overlay never stretch the page.
    const chip = hostEl.querySelector<HTMLElement>('.mr-issue-chip');
    expect(chip).toBeTruthy();
    chip!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
    fixture.detectChanges();
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight);
    expect(window.scrollY).toBe(0);

    // Leaving joined state keeps the desktop shell pinned (independent scroll on main pane while rail/Settings stay fixed).
    fixture.componentInstance.joined.set(false);
    fixture.detectChanges();
    await fixture.whenStable();

    const main = hostEl.querySelector<HTMLElement>('.mr-shell__main');
    expect(main).toBeTruthy();
    expect(main!.scrollHeight).toBeGreaterThan(main!.clientHeight);
    main!.scrollTop = 200;
    expect(main!.scrollTop).toBeGreaterThan(0);
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight);
  });
});
