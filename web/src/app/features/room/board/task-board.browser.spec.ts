import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Frames } from '../../../platform/frames';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TopicStore } from '../../../state/room/topic-store';
import { SelectHarness } from '../../../ui/select/select.harness';
import { TOOLTIP_OPEN_DELAY_MS } from '../../../ui/tooltip/tooltip';
import { TaskBoard, type TaskUpdateEvent } from './board';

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
      roomInfo: () => Promise.resolve({ title: 'Board Room', newcomers: 'since' as const }),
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
    // A long column shows its first five; the rest wait behind Show more.
    expect(hostEl.querySelectorAll('li[mrTaskCard]').length).toBe(5);
    hostEl.querySelector<HTMLButtonElement>('.mr-task-board__more')!.click();
    await fixture.whenStable();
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
    await Promise.allSettled(document.getAnimations().map(a => a.finished));
    fixture.detectChanges();
    await fixture.whenStable();
    const darkAxe = await axe.run(hostEl);
    expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
  });

  it('scrolls a long expanded (wide) Kanban column smoothly with no long frames, chills warm tooltips on scroll, and stays interactive + accessible in light and dark mode', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Wide Board Room', newcomers: 'since' as const }),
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
        TopicStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);
    const frames = TestBed.inject(Frames);

    const now = Date.now();
    const agents = Array.from({ length: 4 }, (_, i) => ({
      id: `a-${String(i + 1)}`,
      name: `Agent ${String(i + 1)}`,
      role: 'agent' as const,
      operatorId: 'm-1',
    }));
    const topics = ['room-ui/board', 'infra/relay', 'desktop/bridge'] as const;
    const tasks: Task[] = Array.from({ length: 100 }, (_, i) => {
      const status = i < 75 ? 'todo' : i < 85 ? 'doing' : i < 92 ? 'review' : 'done';
      return {
        id: `wide-t-${String(i + 1)}`,
        title: `Task #${String(i + 1)}: Smooth column scrolling across rich Kanban cards`,
        notes: i % 2 === 0 ? `Implementation notes for card ${String(i + 1)}.` : '',
        status,
        assigneeId: agents[i % agents.length]!.id,
        issue: `https://github.com/org/repo/${i % 2 === 0 ? 'issues' : 'pull'}/${String(200 + i)}`,
        topicTag: topics[i % topics.length],
        createdBy: 'm-1',
        updatedBy: 'm-1',
        updatedAt: new Date(now - i * 1000).toISOString(),
        revision: 1,
      };
    });

    TestBed.inject(RoomStore).applyStatus(1, {
      title: 'Wide Board Room',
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
      repositories: ['org/repo'],
      claims: [],
      agentInvites: [],
    });
    const topicStore = TestBed.inject(TopicStore);
    for (const tag of topics) topicStore.addDraftTopic(tag);
    TestBed.inject(BoardStore).apply(1, { tasks, ops: [] });
    TestBed.inject(SidePanelStore).openTasks();

    const stage = document.createElement('div');
    stage.style.cssText = 'position: fixed; inset: 0; inline-size: 1040px; block-size: 640px; display: flex;';
    document.body.appendChild(stage);

    const fixture = TestBed.createComponent(TaskBoard);
    const hostEl = fixture.nativeElement as HTMLElement;
    stage.appendChild(hostEl);
    hostEl.style.inlineSize = '1040px';
    fixture.componentRef.setInput('working', { 'wide-t-1': ['Agent 1'], 'wide-t-2': ['Agent 2'] });

    const updates: TaskUpdateEvent[] = [];
    const sub = fixture.componentInstance.taskUpdated.subscribe(ev => updates.push(ev));

    try {
      fixture.detectChanges();
      await fixture.whenStable();
      await expect.poll(() => hostEl.classList.contains('is-wide'), { timeout: 2000 }).toBe(true);

      const lists = Array.from(hostEl.querySelectorAll<HTMLElement>('.mr-task-board__list.mr-scroll-y'));
      expect(lists.length).toBe(4);
      const todoList = lists[0]!;
      expect(todoList.querySelectorAll('li[mrTaskCard]').length).toBe(75);
      expect(todoList.scrollHeight).toBeGreaterThan(todoList.clientHeight * 3);

      // Opaque surface + layout/style containment on wide column scrollers so Blink composites column scrolling cleanly.
      const listStyle = getComputedStyle(todoList);
      expect(listStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
      expect(listStyle.contain).toContain('layout');
      expect(listStyle.contain).toContain('style');

      // Warm tooltip closes on column scroll and cools TooltipCoordinator so subsequent chips under the cursor don't strobe.
      const chips = todoList.querySelectorAll<HTMLElement>('a.mr-issue-chip');
      expect(chips.length).toBe(75);
      chips[0]!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
      await expect
        .poll(() => document.querySelector('mr-tooltip-bubble'), { timeout: TOOLTIP_OPEN_DELAY_MS + 1000 })
        .not.toBeNull();

      todoList.scrollTop = 180;
      todoList.dispatchEvent(new Event('scroll'));
      expect(document.querySelector('mr-tooltip-bubble')).toBeNull();

      chips[3]!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
      expect(document.querySelector('mr-tooltip-bubble')).toBeNull();
      chips[3]!.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));

      // Programmatically scroll down and up the 75-card column across animation frames and assert no long frames.
      todoList.scrollTop = 0;
      await new Promise<void>(r => {
        frames.next(() => {
          r();
        });
      });

      const blockingLoafs: number[] = [];
      let loafObserver: PerformanceObserver | undefined;
      if (typeof PerformanceObserver === 'function') {
        try {
          loafObserver = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              const e = entry as PerformanceEntry & { blockingDuration?: number };
              if ((e.blockingDuration ?? 0) > 50 || e.duration > 100) {
                blockingLoafs.push(e.duration);
              }
            }
          });
          loafObserver.observe({ type: 'long-animation-frame' } as PerformanceObserverInit);
        } catch {
          // Browser build without long-animation-frame; rAF deltas still cover frame timing below.
        }
      }

      const maxScroll = todoList.scrollHeight - todoList.clientHeight;
      const frameDeltas = await new Promise<number[]>(resolve => {
        const deltas: number[] = [];
        let prev = performance.now();
        let frame = 0;
        const totalFrames = 60;
        const step = () => {
          const ts = performance.now();
          if (frame > 0) deltas.push(ts - prev);
          prev = ts;
          const progress = frame <= 40 ? frame / 40 : 1 - (frame - 40) / 40;
          todoList.scrollTop = Math.round(maxScroll * progress);
          if (++frame <= totalFrames) frames.next(step);
          else resolve(deltas);
        };
        frames.next(step);
      });
      loafObserver?.disconnect();

      const sortedDeltas = [...frameDeltas].sort((a, b) => a - b);
      const medianDelta = sortedDeltas[Math.floor(sortedDeltas.length / 2)] ?? 0;
      const p95Delta = sortedDeltas[Math.min(sortedDeltas.length - 1, Math.floor(sortedDeltas.length * 0.95))] ?? 0;
      expect(blockingLoafs).toEqual([]);
      expect(medianDelta).toBeLessThan(28);
      expect(p95Delta).toBeLessThan(50);

      // Sibling columns and window never scrolled.
      expect(lists[1]!.scrollTop).toBe(0);
      expect(lists[2]!.scrollTop).toBe(0);
      expect(lists[3]!.scrollTop).toBe(0);
      expect(window.scrollY).toBe(0);

      // Scroll to bottom and verify last card renders and stays interactive (expand + quick advance).
      todoList.scrollTop = maxScroll;
      fixture.detectChanges();
      await fixture.whenStable();

      const lastCard = todoList.querySelectorAll<HTMLElement>('li[mrTaskCard]')[74]!;
      const titleBtn = lastCard.querySelector<HTMLButtonElement>('button.mr-task-card__title')!;
      expect(titleBtn.textContent?.trim()).toContain('Task #75');
      titleBtn.click();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(lastCard.classList.contains('is-expanded')).toBe(true);
      expect(lastCard.querySelector('.mr-task-card__details')).not.toBeNull();

      const advanceBtn = lastCard.querySelector<HTMLButtonElement>('button.mr-task-card__advance')!;
      advanceBtn.click();
      fixture.detectChanges();
      expect(updates).toHaveLength(1);
      expect(updates[0]?.task.id).toBe('wide-t-75');
      expect(updates[0]?.change).toEqual({ status: 'doing' });

      // Light + dark mode accessibility check on the wide scrolled board (including expanded card).
      const lightAxe = await axe.run(hostEl);
      expect(lightAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

      document.documentElement.setAttribute('data-theme', 'dark');
      await Promise.allSettled(document.getAnimations().map(a => a.finished));
      fixture.detectChanges();
      await fixture.whenStable();
      expect(getComputedStyle(todoList).backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
      const darkAxe = await axe.run(hostEl);
      expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
    } finally {
      sub.unsubscribe();
      fixture.destroy();
      stage.remove();
    }
  });
});
