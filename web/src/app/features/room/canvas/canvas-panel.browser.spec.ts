/* eslint-disable @angular-eslint/no-experimental -- vitest/browser userEvent carries an @experimental JSDoc tag */
import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { userEvent } from 'vitest/browser';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import type { CanvasObject } from '../../../data-plane/canvas-contract';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { makeFakeRoomSource } from '../../../data-plane/data-plane.contract';
import { InThreadDataPlane } from '../../../data-plane/in-thread-data-plane';
import { Frames } from '../../../platform/frames';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { CanvasPanel } from './canvas-panel';
import type { CanvasStore } from './canvas-store';
import { LocalCanvasAdapter } from './local-canvas-adapter';

@Component({
  imports: [CanvasPanel],
  template: `
    <div class="canvas-host-wrap" [class.is-narrow]="narrow()">
      <mr-canvas-panel
        class="canvas-host-panel"
        [roomId]="room()"
        [open]="open()"
        [initialCanvasId]="initialCanvasId()"
        [isRestore]="isRestore()"
        (closed)="open.set(false)"
        (restoredMissing)="open.set(false); missingCount.set(missingCount() + 1)"
      />
    </div>
  `,
  styles: `
    .canvas-host-wrap {
      display: flex;
      inline-size: 960px;
      block-size: 640px;
    }
    .canvas-host-wrap.is-narrow {
      inline-size: 720px;
    }
    .canvas-host-panel {
      flex: 1 1 auto;
    }
  `,
})
class CanvasHost {
  readonly room = signal('');
  readonly open = signal(true);
  readonly narrow = signal(false);
  readonly initialCanvasId = signal<string | undefined>(undefined);
  readonly isRestore = signal<boolean | undefined>(undefined);
  readonly missingCount = signal(0);
}

function nextFrame(frames: Frames): Promise<void> {
  return new Promise(resolve => {
    frames.next(() => {
      resolve();
    });
  });
}

async function settle(fixture: ComponentFixture<unknown>, frames = 3): Promise<void> {
  const raf = TestBed.inject(Frames);
  for (let i = 0; i < frames; i++) {
    await fixture.whenStable();
    await nextFrame(raf);
  }
  await fixture.whenStable();
}

describe('CanvasPanel real-browser interaction, lifecycle, and accessibility', () => {
  async function mount(options: { plane?: DataPlane; room?: string; autoCreate?: boolean } = {}) {
    const livePeer: { port: MessagePort | null } = { port: null };
    const plane =
      options.plane ??
      ({
        isLocal: false,
        label: 'browser-test',
        canvasAdapter: new LocalCanvasAdapter({ memoryOnly: true }),
        livePort: () => {
          const ch = new MessageChannel();
          livePeer.port = ch.port1;
          return Promise.resolve(ch.port2);
        },
        setVisibility: () => undefined,
        events: () => () => undefined,
      } as unknown as DataPlane);

    TestBed.configureTestingModule({
      imports: [CanvasHost],
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        RoomStore,
        BoardStore,
        DecisionsStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane', 'canvas']);
    const fixture = TestBed.createComponent(CanvasHost);
    fixture.componentInstance.room.set(options.room ?? `cv-${Math.random().toString(36).slice(2, 10)}`);
    fixture.autoDetectChanges();
    await settle(fixture);
    const panel = fixture.debugElement.query(By.directive(CanvasPanel)).componentInstance as CanvasPanel;
    const store = (panel as unknown as { store: CanvasStore }).store;
    await vi.waitFor(() => {
      expect(store.status()).toBe('ready');
      expect(panel.getRendererForTest()).toBeTruthy();
    });
    if (options.autoCreate !== false && !store.activeCanvasId()) {
      await store.createCanvas('Canvas 1');
    }
    await settle(fixture);
    return { fixture, panel, store, el: fixture.nativeElement as HTMLElement, livePeer };
  }

  it('does not auto-create Canvas 1 on loadRoom when room is empty (NB1)', async () => {
    const { store, el } = await mount({ autoCreate: false });
    expect(store.canvases()).toHaveLength(0);
    expect(store.activeCanvasId()).toBeNull();
    const createBtn = [...el.querySelectorAll<HTMLButtonElement>('.mr-canvas-empty button')].find(b =>
      b.textContent?.includes('Create canvas')
    );
    expect(createBtn).toBeTruthy();
    expect(createBtn?.disabled).toBe(false);
  });

  it('handles real mouse clicks on toolbar, empty-state, inspector swatch, and inline editor without pointer capture hijacking', async () => {
    const { fixture, store, el } = await mount();

    // Real click on empty-state "Add a note" button creates a note and opens inline editor.
    const addBtn = [...el.querySelectorAll<HTMLButtonElement>('.mr-canvas-empty button')].find(b =>
      b.textContent?.includes('Add a note')
    );
    expect(addBtn).toBeTruthy();
    await userEvent.click(addBtn!);
    await settle(fixture, 4);
    expect(store.objects()).toHaveLength(1);

    // Real click inside inline textarea keeps it open.
    const ta = el.querySelector<HTMLTextAreaElement>('.mr-canvas-editor');
    expect(ta).toBeTruthy();
    const editing = store.editingId();
    await userEvent.click(ta!);
    await settle(fixture);
    expect(store.editingId()).toBe(editing);

    // Commit editor so inspector appears, then click blue swatch.
    await userEvent.keyboard('{Escape}');
    await settle(fixture);
    const blue = el.querySelector<HTMLButtonElement>('.mr-canvas-inspector__swatch[data-preset="blue"]');
    expect(blue).toBeTruthy();
    await userEvent.click(blue!);
    await settle(fixture);
    expect(store.objects()[0]?.color).toBe('blue');

    // Real click on toolbar Note tool selects it.
    const noteTool = el.querySelector<HTMLButtonElement>('button[aria-label="Note (N)"]');
    await userEvent.click(noteTool!);
    await settle(fixture);
    expect(store.tool()).toBe('note');
  });

  it('remounts SceneRenderer cleanly across Canvas -> Outline -> Canvas and draws pixels onto the new canvas', async () => {
    const { fixture, store, el } = await mount();
    await store.addNote(0, 0, 'Visible note', 'amber');
    await settle(fixture);

    const before = el.querySelector<HTMLCanvasElement>('canvas.mr-canvas-layer--scene')!;
    const beforeWidth = before.width;
    const beforeHeight = before.height;
    const dpr = before.width / before.clientWidth;
    const pxBefore = before.getContext('2d')!.getImageData(Math.round(260 * dpr), Math.round(190 * dpr), 1, 1).data;
    expect(pxBefore[3]).toBe(255);

    store.setViewMode('outline');
    await settle(fixture);
    store.setViewMode('canvas');
    await settle(fixture, 5);

    const after = el.querySelector<HTMLCanvasElement>('canvas.mr-canvas-layer--scene')!;
    expect(after).not.toBe(before);
    expect(after.width).toBe(beforeWidth);
    expect(after.height).toBe(beforeHeight);
    const pxAfter = after.getContext('2d')!.getImageData(Math.round(260 * dpr), Math.round(190 * dpr), 1, 1).data;
    expect(pxAfter[3]).toBe(255);
  });

  it('keeps stage and outline keyboard shortcuts isolated from focused buttons and inputs', async () => {
    const { fixture, store, el } = await mount();
    const a = await store.addNote(0, 0, 'Alpha', 'amber');
    await store.addNote(0, 400, 'Beta', 'amber');
    store.selectOnly(a!.id);
    await settle(fixture);

    // Enter & Space on toolbar buttons activate those buttons instead of editing or panning.
    const handBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Hand (H)"]')!;
    handBtn.focus();
    await userEvent.keyboard('{Enter}');
    await settle(fixture);
    expect(store.tool()).toBe('hand');
    expect(store.editingId()).toBeNull();

    // Typing & Backspace in room card picker search never deletes selected objects.
    const pickerBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Add from room"]')!;
    await userEvent.click(pickerBtn);
    await settle(fixture);
    const search = el.querySelector<HTMLInputElement>('.mr-canvas-picker__search')!;
    search.focus();
    await userEvent.keyboard('road map{Backspace}');
    await settle(fixture);
    expect(search.value).toBe('road ma');
    expect(store.objects()).toHaveLength(2);

    // Enter on row 2 Delete button in Outline deletes row 2 without switching views.
    store.setViewMode('outline');
    await settle(fixture);
    const rows = el.querySelectorAll<HTMLElement>('[role="treeitem"]');
    const delBtn = rows[1]!.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!;
    delBtn.focus();
    await userEvent.keyboard('{Enter}');
    await settle(fixture);
    expect(store.objects().map(o => o.id)).toEqual([a!.id]);
    expect(store.viewMode()).toBe('outline');
  });

  it('stops live-lane drawing when closed and recovers livePort after tab visibility hidden -> visible', async () => {
    const fake = makeFakeRoomSource({ isLocal: false });
    const plane = new InThreadDataPlane(fake.source);
    // Fake room source has no P2P canvas session; test livePort/visibility lifecycle on InThreadDataPlane with fallback scene store.
    (plane as unknown as { canvasAdapter?: unknown }).canvasAdapter = undefined;
    const room = `vis-${Math.random().toString(36).slice(2, 10)}`;
    const { fixture, panel, store } = await mount({ plane, room });
    const canvasId = store.activeCanvasId()!;

    // Tab hidden -> visible re-acquires livePort automatically.
    plane.setVisibility('hidden');
    plane.setVisibility('visible');
    await settle(fixture, 4);
    expect(
      plane.dispatchLiveMessage(room, canvasId, {
        kind: 'cursors',
        cursors: [{ sessionId: 's-vis', memberId: 'm-1', name: 'Ada', colorIndex: 2, x: 40, y: 40, ts: 1 }],
      })
    ).toBe(true);

    // Closing the panel detaches livePort so 0 frames draw while closed, and switching rooms while closed never auto-creates canvases.
    fixture.componentInstance.open.set(false);
    await settle(fixture);
    const r = panel.getRendererForTest()!;
    const before = r.stats().overlayDraws;
    expect(
      plane.dispatchLiveMessage(room, canvasId, {
        kind: 'cursors',
        cursors: [{ sessionId: 's-closed', memberId: 'm-2', name: 'Bob', colorIndex: 3, x: 80, y: 80, ts: 2 }],
      })
    ).toBe(false);
    await settle(fixture, 6);
    expect(r.stats().overlayDraws - before).toBe(0);

    // Reopening the panel restores livePort delivery cleanly (R3-S1).
    fixture.componentInstance.open.set(true);
    await settle(fixture, 5);
    expect(
      plane.dispatchLiveMessage(room, canvasId, {
        kind: 'cursors',
        cursors: [{ sessionId: 's-reopen', memberId: 'm-4', name: 'Dan', colorIndex: 5, x: 70, y: 70, ts: 4 }],
      })
    ).toBe(true);
    await settle(fixture, 3);

    // Outline view also detaches livePort so 0 frames draw into the destroyed canvas.
    store.setViewMode('outline');
    await settle(fixture, 3);
    const beforeOutline = panel.getRendererForTest()!.stats().overlayDraws;
    expect(
      plane.dispatchLiveMessage(room, canvasId, {
        kind: 'cursors',
        cursors: [{ sessionId: 's-outline', memberId: 'm-3', name: 'Cam', colorIndex: 4, x: 90, y: 90, ts: 3 }],
      })
    ).toBe(false);
    await settle(fixture, 4);
    expect(panel.getRendererForTest()!.stats().overlayDraws - beforeOutline).toBe(0);
  });

  it('merges concurrent multi-tab edits and preserves peer edits on undo in IndexedDB', async () => {
    const room = `idb-merge-${Math.random().toString(36).slice(2, 10)}`;
    const tabA = new LocalCanvasAdapter();
    const tabB = new LocalCanvasAdapter();
    const cv = await tabA.createCanvas(room, 'Shared');
    await tabB.listCanvases(room);

    const makeNote = (id: string): CanvasObject => ({
      id, kind: 'note', x: 0, y: 0, w: 220, h: 140, z: 1, color: 'amber', textSize: 'm', text: id, updatedAt: 0,
    });
    await tabA.applyBatch(room, cv.id, [{ op: 'create', object: makeNote('note-a') }]);
    await tabB.applyBatch(room, cv.id, [{ op: 'create', object: makeNote('note-b') }]);

    const reloaded = await new LocalCanvasAdapter().loadCanvas(room, cv.id);
    expect(reloaded.objects.map(o => o.id).sort()).toEqual(['note-a', 'note-b']);

    // Tab A undoing its own create must preserve Tab B's concurrently created note.
    await tabA.undo(room, cv.id);
    const afterUndo = await new LocalCanvasAdapter().loadCanvas(room, cv.id);
    expect(afterUndo.objects.map(o => o.id)).toEqual(['note-b']);
  });

  it('handles panel resize, Escape on picker/archive/connect popovers, Outline Move mode, Tab exit, Go-to focus, and deleting last row', async () => {
    const { fixture, store, el } = await mount();
    await store.addNote(0, 0, 'Alpha', 'amber');
    await settle(fixture);

    // Resizing host from 960 -> 720 updates backing store width cleanly without errors (NB1).
    fixture.componentInstance.narrow.set(true);
    await settle(fixture, 6);
    const stage = el.querySelector<HTMLElement>('.mr-canvas-stage')!;
    const scene = el.querySelector<HTMLCanvasElement>('canvas.mr-canvas-layer--scene')!;
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
    expect(Math.abs(scene.width - Math.round(stage.getBoundingClientRect().width * dpr))).toBeLessThanOrEqual(2);

    // Archive confirm moves focus into confirm and Escape restores focus to Archive button (R3-S4).
    const archiveBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Archive canvas"]')!;
    archiveBtn.focus();
    await userEvent.keyboard('{Enter}');
    await settle(fixture);
    expect(el.querySelector('.mr-canvas-panel__rename')?.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await settle(fixture);
    expect(el.querySelector('.mr-canvas-panel__rename')).toBeNull();
    expect((document.activeElement as HTMLElement | null)?.getAttribute('aria-label')).toBe('Archive canvas');

    // Opening picker focuses search so immediate Escape closes it (R3-S5), and Escape clears non-empty filter first.
    await userEvent.click(el.querySelector<HTMLButtonElement>('button[aria-label="Add from room"]')!);
    await settle(fixture);
    expect(el.querySelector('mr-canvas-card-picker')?.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await settle(fixture);
    // The picker is a popover: it stays on the page until its way out has played.
    await expect.poll(() => el.querySelector('mr-canvas-card-picker')).toBeNull();

    await userEvent.click(el.querySelector<HTMLButtonElement>('button[aria-label="Add from room"]')!);
    await settle(fixture);
    await userEvent.keyboard('road{Escape}{Escape}');
    await settle(fixture);
    await expect.poll(() => el.querySelector('mr-canvas-card-picker')).toBeNull();

    // Outline: Tab leaves tree immediately, Move mode responds to arrows, Go-to focuses stage, deleting last row keeps focus inside panel.
    store.setViewMode('outline');
    await settle(fixture);
    const tree = el.querySelector<HTMLElement>('[role="tree"]')!;
    tree.focus();
    await userEvent.tab();
    expect(tree.contains(document.activeElement) && document.activeElement !== tree).toBe(false);

    const moveBtn = [...el.querySelectorAll<HTMLButtonElement>('[role="treeitem"] button')].find(b => b.textContent?.trim() === 'Move mode')!;
    moveBtn.focus();
    await userEvent.keyboard('{Enter}{ArrowRight}{ArrowRight}');
    await settle(fixture);
    expect(store.moveMode()).toBe(true);
    expect(store.moveOffset()).toEqual({ dx: 32, dy: 0 });
    await userEvent.keyboard('{Escape}');
    await settle(fixture);

    const goToBtn = [...el.querySelectorAll<HTMLButtonElement>('[role="treeitem"] button')].find(b => b.textContent?.trim() === 'Go to')!;
    goToBtn.focus();
    await userEvent.keyboard('{Enter}');
    await settle(fixture, 5);
    expect(store.viewMode()).toBe('canvas');
    expect(document.activeElement?.classList.contains('mr-canvas-stage')).toBe(true);

    // Deleting the last Outline row keeps focus inside the panel (N-2).
    store.setViewMode('outline');
    await settle(fixture);
    const tree2 = el.querySelector<HTMLElement>('[role="tree"]')!;
    tree2.focus();
    await userEvent.keyboard('{Delete}');
    await settle(fixture, 4);
    expect(store.objects()).toHaveLength(0);
    expect(el.querySelector('aside')?.contains(document.activeElement)).toBe(true);
  });

  it('releases superseded slow livePort channels, retains focus after confirming archive, and omits m/c from connector aria-keyshortcuts (R4-S1, N1, N2)', async () => {
    const fake = makeFakeRoomSource({ isLocal: false });
    const plane = new InThreadDataPlane(fake.source);
    (plane as unknown as { canvasAdapter?: unknown }).canvasAdapter = undefined;
    const room = `r4-reg-${Math.random().toString(36).slice(2, 10)}`;

    let deferNext = false;
    let resolveDeferred: ((port: MessagePort) => void) | null = null;
    const origLivePort = plane.livePort.bind(plane);
    const releaseCalls: { roomId: string; canvasId: string; hasPort: boolean }[] = [];
    const origRelease = plane.releaseLivePort.bind(plane);
    plane.releaseLivePort = (rId, cId, port) => {
      releaseCalls.push({ roomId: rId, canvasId: cId, hasPort: Boolean(port) });
      origRelease(rId, cId, port);
    };
    plane.livePort = (rId, cId) => {
      if (deferNext) {
        deferNext = false;
        return new Promise<MessagePort>(resolve => {
          resolveDeferred = resolve;
        });
      }
      return origLivePort(rId, cId);
    };

    const { fixture, store, el } = await mount({ plane, room });
    const cvA = store.activeCanvasId()!;

    // Trigger a slow livePort on canvas B, then supersede by closing before it resolves (R4-S1).
    deferNext = true;
    await store.createCanvas('Second');
    const cvB = store.activeCanvasId()!;
    await settle(fixture);
    expect(resolveDeferred).not.toBeNull();

    fixture.componentInstance.open.set(false);
    await settle(fixture);

    const latePort = await origLivePort(room, cvB);
    resolveDeferred!(latePort);
    await settle(fixture, 4);

    // Superseded latePort must have been released via port-scoped releaseLivePort so plane closes its channel!
    expect(releaseCalls.some(c => c.canvasId === cvB && c.hasPort)).toBe(true);
    expect(
      plane.dispatchLiveMessage(room, cvB, {
        kind: 'cursors',
        cursors: [{ sessionId: 's-late', memberId: 'm-1', name: 'Ada', colorIndex: 1, x: 1, y: 1, ts: 1 }],
      })
    ).toBe(false);

    // Reopen panel, confirm Archive on cvB, and verify focus stays inside the panel (N1).
    fixture.componentInstance.open.set(true);
    await settle(fixture, 4);
    const archiveBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Archive canvas"]')!;
    archiveBtn.focus();
    await userEvent.keyboard('{Enter}');
    await settle(fixture);
    const confirmBtn = el.querySelector<HTMLButtonElement>('.mr-canvas-panel__rename button[type="button"]')!;
    await userEvent.click(confirmBtn);
    await settle(fixture, 4);
    expect(store.activeCanvasId()).toBe(cvA);
    expect(document.activeElement).not.toBe(document.body);
    expect(el.querySelector('aside')?.contains(document.activeElement)).toBe(true);

    // Connector row in Outline advertises aria-keyshortcuts without m or c (N2).
    const n1 = await store.addNote(0, 0, 'Start', 'amber');
    const n2 = await store.addNote(300, 0, 'End', 'blue');
    await store.addConnector(n1!.id, n2!.id);
    store.setViewMode('outline');
    await settle(fixture, 4);

    const rows = [...el.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    const connectorRow = rows.find(r => r.textContent?.includes('Start') && r.textContent?.includes('End'));
    const noteRow = rows.find(r => r.textContent?.includes('Start') && !r.textContent?.includes('End'));
    expect(connectorRow?.getAttribute('aria-keyshortcuts')).toBe('Enter g Delete');
    expect(noteRow?.getAttribute('aria-keyshortcuts')).toBe('Enter g m c Delete');

    plane.dispose();
  });

  it('collapses computed display to none and resets maximized on closePanel() and external open=false', async () => {
    const { fixture, panel, el } = await mount();
    const host = el.querySelector<HTMLElement>('mr-canvas-panel')!;
    const aside = el.querySelector<HTMLElement>('aside.mr-canvas-panel')!;

    expect(getComputedStyle(host).display).toBe('flex');
    expect(getComputedStyle(aside).display).toBe('flex');
    expect(aside.getBoundingClientRect().width).toBeGreaterThan(0);

    // Maximize via UI button when beside-mode is active, otherwise via model signal.
    const maxBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Maximize Canvas"]');
    if (maxBtn) {
      await userEvent.click(maxBtn);
    } else {
      panel.maximized.set(true);
    }
    await settle(fixture);
    expect(panel.maximized()).toBe(true);
    expect(host.classList.contains('is-maximized')).toBe(true);
    expect(aside.classList.contains('is-maximized')).toBe(true);

    // Closing via the panel Close button hides host and aside via display:none and clears maximize.
    const closeBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Close Canvas"]')!;
    await userEvent.click(closeBtn);
    await settle(fixture);
    expect(fixture.componentInstance.open()).toBe(false);
    expect(panel.maximized()).toBe(false);
    expect(host.hidden).toBe(true);
    expect(aside.hidden).toBe(true);
    expect(host.classList.contains('is-maximized')).toBe(false);
    expect(aside.classList.contains('is-maximized')).toBe(false);
    expect(getComputedStyle(host).display).toBe('none');
    expect(getComputedStyle(aside).display).toBe('none');
    expect(aside.getBoundingClientRect().width).toBe(0);

    // Reopen, maximize again, then close via external [open]="false" (header toggle / panel switch).
    fixture.componentInstance.open.set(true);
    await settle(fixture, 4);
    expect(panel.maximized()).toBe(false);
    expect(getComputedStyle(host).display).toBe('flex');
    expect(getComputedStyle(aside).display).toBe('flex');
    expect(aside.getBoundingClientRect().width).toBeGreaterThan(0);

    panel.maximized.set(true);
    await settle(fixture);
    expect(panel.maximized()).toBe(true);
    expect(host.classList.contains('is-maximized')).toBe(true);

    fixture.componentInstance.open.set(false);
    await settle(fixture);
    expect(panel.maximized()).toBe(false);
    expect(host.hidden).toBe(true);
    expect(aside.hidden).toBe(true);
    expect(host.classList.contains('is-maximized')).toBe(false);
    expect(aside.classList.contains('is-maximized')).toBe(false);
    expect(getComputedStyle(host).display).toBe('none');
    expect(getComputedStyle(aside).display).toBe('none');
    expect(aside.getBoundingClientRect().width).toBe(0);
  });
});
