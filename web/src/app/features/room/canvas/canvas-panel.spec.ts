import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { describe, expect, it, vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import type { CanvasAdapterStatus } from '../../../data-plane/canvas-contract';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Frames } from '../../../platform/frames';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { RoomStore } from '../../../state/room/room-store';
import { CanvasPanel } from './canvas-panel';
import { LocalCanvasAdapter } from './local-canvas-adapter';

const ROOM = 'room-panel-spec';

/** Animation frames the test runs by hand, so what waits for a frame does not depend on jsdom's frame clock. */
class ManualFrames {
  private readonly queue = new Map<number, () => void>();
  private lastId = 0;

  next(fn: () => void): () => void {
    const id = ++this.lastId;
    this.queue.set(id, fn);
    return () => {
      this.queue.delete(id);
    };
  }

  /** Runs the frames asked for so far; frames they ask for wait for the next call. */
  run(): void {
    const batch = [...this.queue.values()];
    this.queue.clear();
    for (const fn of batch) fn();
  }
}

describe('CanvasPanel & Accessible Outline View', () => {
  let fixture: ComponentFixture<CanvasPanel>;
  let el: HTMLElement;

  async function settle() {
    for (let i = 0; i < 6; i++) {
      await fixture.whenStable();
      await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
    }
  }

  async function mount(frames?: ManualFrames) {
    const adapter = new LocalCanvasAdapter({ memoryOnly: true });
    const mockPlane = {
      isLocal: false,
      label: 'browser',
      canvasAdapter: adapter,
      livePort: () => Promise.resolve(new MessageChannel().port2),
      setVisibility: () => undefined,
      events: () => () => undefined,
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: mockPlane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        RoomStore,
        BoardStore,
        DecisionsStore,
        ...(frames ? [{ provide: Frames, useValue: frames }] : []),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane', 'canvas']);

    fixture = TestBed.createComponent(CanvasPanel);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('open', true);
    el = fixture.nativeElement as HTMLElement;
    await settle();
    return { adapter, board: TestBed.inject(BoardStore) };
  }

  it('creates a note from empty state, respects IME composition in inline editor, and shows Inspector with 8 presets', async () => {
    await mount();

    expect(el.textContent).toContain('Put ideas, tasks and decisions side by side.');
    const addBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Add a note'));
    expect(addBtn).toBeTruthy();
    addBtn!.click();
    await settle();

    // Inline DOM textarea opens immediately for the new note.
    const editor = el.querySelector<HTMLTextAreaElement>('.mr-canvas-editor');
    expect(editor).toBeTruthy();

    // IME compositionstart suppresses mid-composition updates; compositionend + blur commits cleanly.
    editor!.dispatchEvent(new Event('compositionstart'));
    editor!.value = 'にほん';
    editor!.dispatchEvent(new Event('input'));
    await settle();
    editor!.value = '日本語';
    editor!.dispatchEvent(new Event('compositionend'));
    await settle();
    editor!.dispatchEvent(new Event('blur'));
    await settle();

    const store = fixture.componentInstance['store'];
    expect(store.objects()[0]?.text).toBe('日本語');

    // Inspector is now visible with all 8 accessible colour presets.
    const swatches = el.querySelectorAll('.mr-canvas-inspector__swatch');
    expect(swatches.length).toBe(8);
  });

  it('inserts a live Task Room Card from the picker and emits openTask when clicking Open task', async () => {
    const { board } = await mount();
    board.apply(1, {
      tasks: [
        {
          id: 'task-99',
          title: 'Audit canvas accessibility',
          notes: '',
          status: 'todo',
          createdBy: 'm1',
          updatedAt: '2026-12-02T00:00:00Z',
          updatedBy: 'm1',
          revision: 1,
        },
      ],
      ops: [],
    });
    await settle();

    const openedTasks: string[] = [];
    fixture.componentInstance.openTask.subscribe(id => openedTasks.push(id));

    const addFromRoomBtn = [...el.querySelectorAll('button')].find(b =>
      b.textContent?.includes('Add from room')
    );
    expect(addFromRoomBtn).toBeTruthy();
    addFromRoomBtn!.click();
    await settle();

    // The picker is a popover: without the popover API (jsdom) it opens in the overlay container, outside the panel.
    const taskRow = [...document.querySelectorAll('.mr-canvas-picker__row')].find(b =>
      b.textContent?.includes('Audit canvas accessibility')
    ) as HTMLButtonElement | undefined;
    expect(taskRow).toBeTruthy();
    taskRow!.click();
    await settle();

    const openTaskBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Open task');
    expect(openTaskBtn).toBeTruthy();
    openTaskBtn!.click();
    expect(openedTasks).toEqual(['task-99']);
  });

  it('supports Outline keyboard navigation, Move mode (16px / Shift 64px), and non-drag Connect to…', async () => {
    await mount();
    const store = fixture.componentInstance['store'];
    const n1 = await store.addNote(100, 100, 'Alpha');
    const n2 = await store.addNote(400, 100, 'Beta');
    expect(n1 && n2).toBeTruthy();

    // Switch to Outline view.
    store.setViewMode('outline');
    await settle();

    const tree = el.querySelector<HTMLElement>('[role="tree"]');
    expect(tree).toBeTruthy();
    const items = el.querySelectorAll('[role="treeitem"]');
    expect(items.length).toBe(2);
    expect(items[0]!.getAttribute('aria-setsize')).toBe('2');
    expect(items[0]!.getAttribute('aria-posinset')).toBe('1');
    expect(items[1]!.getAttribute('aria-posinset')).toBe('2');

    // Keyboard navigation: Home selects first item, M enters Move mode, ArrowRight +16, Shift+ArrowDown +64, Enter commits.
    tree!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await settle();
    expect(store.selectedIds().has(n1!.id)).toBe(true);

    tree!.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
    await settle();
    expect(store.moveMode()).toBe(true);

    tree!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    tree!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
    tree!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();

    const moved = store.objects().find(o => o.id === n1!.id);
    expect(moved).toMatchObject({ x: 116, y: 164 });
    expect(store.moveMode()).toBe(false);

    // Non-drag Connect to… button creates a connector without dragging (n2 is now first in reading order after n1 moved down).
    const connectBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Connect to…');
    expect(connectBtn).toBeTruthy();
    connectBtn!.click();
    await settle();

    const confirmBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Connect');
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await settle();

    expect(
      store.objects().some(
        o =>
          o.kind === 'connector' &&
          ((o.fromId === n1!.id && o.toId === n2!.id) || (o.fromId === n2!.id && o.toId === n1!.id))
      )
    ).toBe(true);

    // Clicking Go to switches back to Canvas view and selects that object.
    const goToBtn = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Go to');
    expect(goToBtn).toBeTruthy();
    const spy = vi.spyOn(store, 'setViewMode');
    goToBtn!.click();
    await settle();
    expect(spy).toHaveBeenCalledWith('canvas');
  });

  it('shows waiting-for-key state with disabled empty-state actions until ready and forwards pointermove live cursors (S1, S2)', async () => {
    const frames = new ManualFrames();
    await mount(frames);
    const store = fixture.componentInstance['store'];
    let currentState: CanvasAdapterStatus = 'waiting-epoch';
    let currentUnsupported = 0;
    const stateListeners = new Set<(s: CanvasAdapterStatus) => void>();
    const unsupportedListeners = new Set<(count: number) => void>();
    const sentCursors: { x: number; y: number }[] = [];
    const base = new LocalCanvasAdapter({ memoryOnly: true });

    store.setAdapter({
      getState: () => currentState,
      subscribeState: (_roomId, fn) => {
        stateListeners.add(fn);
        return () => { stateListeners.delete(fn); };
      },
      getUnsupportedCount: () => currentUnsupported,
      subscribeUnsupportedCount: (_roomId, fn) => {
        unsupportedListeners.add(fn);
        return () => { unsupportedListeners.delete(fn); };
      },
      listCanvases: r => (currentState === 'ready' ? base.listCanvases(r) : Promise.resolve([])),
      createCanvas: (r, t) => base.createCanvas(r, t),
      renameCanvas: (r, id, t) => base.renameCanvas(r, id, t),
      archiveCanvas: (r, id) => base.archiveCanvas(r, id),
      loadCanvas: (r, id) => base.loadCanvas(r, id),
      applyBatch: (r, id, ops) => base.applyBatch(r, id, ops),
      undo: (r, id) => base.undo(r, id),
      redo: (r, id) => base.redo(r, id),
      canUndo: (r, id) => base.canUndo(r, id),
      canRedo: (r, id) => base.canRedo(r, id),
      subscribe: (r, id, fn) => base.subscribe(r, id, fn),
      sendLiveCursor: (_r, _id, cur) => { sentCursors.push({ x: cur.x, y: cur.y }); },
    });

    await store.loadRoom('room-wait');
    await settle();

    const addNoteBtn = [...el.querySelectorAll<HTMLButtonElement>('.mr-canvas-empty button')].find(b =>
      b.textContent?.includes('Add a note')
    );
    expect(addNoteBtn?.disabled).toBe(true);
    expect(el.querySelector('.mr-canvas-panel__error')?.textContent).toContain('Waiting for the room host');
    // N-a: empty-state body does not repeat the status waiting message.
    expect(el.querySelector('.mr-canvas-empty__body')?.textContent).not.toContain('Waiting for the room host');

    // A device the host's roster does not list yet says so, and still cannot add anything.
    currentState = 'waiting-roster';
    for (const fn of [...stateListeners]) fn('waiting-roster');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.mr-canvas-panel__error')?.textContent).toContain(
        "Waiting for the room host to confirm this device. The Canvas opens once the host's device is online."
      );
    });
    expect(addNoteBtn?.disabled).toBe(true);

    // Connected older host without Canvas reports host-needs-update and keeps Add a note disabled.
    currentState = 'host-needs-update';
    for (const fn of [...stateListeners]) fn('host-needs-update');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.mr-canvas-panel__error')?.textContent).toContain('The host needs to update to use the Canvas');
    });
    expect(addNoteBtn?.disabled).toBe(true);

    // Host grants VFS epoch -> transitions smoothly to ready without reload and enables Add a note.
    currentState = 'ready';
    for (const fn of [...stateListeners]) fn('ready');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(store.canEdit()).toBe(true);
    });
    expect(addNoteBtn?.disabled).toBe(false);
    expect(el.querySelector('.mr-canvas-panel__error')).toBeNull();

    // S-2: Connected peers without Canvas show localized count notice while editing remains enabled.
    currentUnsupported = 1;
    for (const fn of [...unsupportedListeners]) fn(1);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.mr-canvas-panel__error')?.textContent).toContain("1 person in this room can't see the Canvas yet.");
    });
    expect(addNoteBtn?.disabled).toBe(false);
    currentUnsupported = 2;
    for (const fn of [...unsupportedListeners]) fn(2);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.mr-canvas-panel__error')?.textContent).toContain("2 people in this room can't see the Canvas yet.");
    });
    currentUnsupported = 0;
    for (const fn of [...unsupportedListeners]) fn(0);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(el.querySelector('.mr-canvas-panel__error')).toBeNull();
    });

    // Moving the pointer over the stage forwards world coordinates to sendLiveCursor on the next frame;
    // pointerleave cancels the frame still waiting. The clock steps past the ~30 Hz throttle between moves, so only
    // the pointerleave can hold the second move back.
    await store.createCanvas('Canvas 1');
    fixture.detectChanges();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const stage = el.querySelector<HTMLElement>('.mr-canvas-stage')!;
    stage.dispatchEvent(new PointerEvent('pointermove', { clientX: 240, clientY: 180, bubbles: true }));
    expect(sentCursors).toHaveLength(0);
    frames.run();
    expect(sentCursors).toHaveLength(1);

    vi.setSystemTime(1_000_100);
    stage.dispatchEvent(new PointerEvent('pointermove', { clientX: 260, clientY: 190, bubbles: true }));
    stage.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
    frames.run();
    await settle();
    frames.run();
    expect(sentCursors).toHaveLength(1);

    // The next move over the stage is forwarded again.
    vi.setSystemTime(1_000_200);
    stage.dispatchEvent(new PointerEvent('pointermove', { clientX: 280, clientY: 200, bubbles: true }));
    frames.run();
    expect(sentCursors).toHaveLength(2);
  });
});
