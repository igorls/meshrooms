import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input } from '@angular/core';
import { SidePanelStore, type SidePanelKind } from '../../../state/prefs/side-panel-store';

/** One of the room's views on a phone: the conversation, or a panel that covers it. */
export type RoomViewId = Exclude<SidePanelKind, 'none'> | 'chat';

/** The names of the views, as the room header's copy has them. */
export interface RoomViewLabels {
  readonly viewChat: string;
  readonly thisWork: string;
  readonly tasks: string;
  readonly decisions: string;
  readonly documents: string;
  readonly canvas: string;
  readonly roomDetails: string;
  readonly views: string;
}

interface RoomViewTab {
  readonly id: RoomViewId;
  readonly label: string;
  readonly count: number;
}

/**
 * The phone's row of room views, under the room header: Chat, This work, Tasks, Decisions, Documents, Canvas, Room
 * details, in the order of the wide header's switcher. On a phone a panel covers the conversation, so the panels and
 * the conversation are views of one place, picked from one row (and by swiping sideways across the room), instead of
 * a list behind the header's menu. It loads only where the phone layout shows it, so it reads and sets the open panel
 * itself.
 */
@Component({
  selector: 'mr-room-views',
  templateUrl: './room-views.html',
  styleUrl: './room-views.css',
})
export class RoomViews {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly sidePanel = inject(SidePanelStore);

  readonly labels = input.required<RoomViewLabels>();
  readonly openTasks = input<number>(0);
  readonly openDecisions = input<number>(0);
  /** Whether the room's shared documents and Canvas are offered here. */
  readonly documents = input<boolean>(false);
  readonly canvas = input<boolean>(false);

  protected readonly active = computed<RoomViewId>(() => {
    const kind = this.sidePanel.kind();
    return kind === 'none' ? 'chat' : kind;
  });

  protected readonly views = computed<readonly RoomViewTab[]>(() => {
    const t = this.labels();
    const tabs: RoomViewTab[] = [
      { id: 'chat', label: t.viewChat, count: 0 },
      { id: 'work', label: t.thisWork, count: 0 },
      { id: 'tasks', label: t.tasks, count: this.openTasks() },
      { id: 'decisions', label: t.decisions, count: this.openDecisions() },
    ];
    if (this.documents()) tabs.push({ id: 'documents', label: t.documents, count: 0 });
    if (this.canvas()) tabs.push({ id: 'canvas', label: t.canvas, count: 0 });
    tabs.push({ id: 'details', label: t.roomDetails, count: 0 });
    return tabs;
  });

  constructor() {
    const injector = inject(Injector);
    // The view being shown stays in sight in the row, however many views there are.
    effect(() => {
      const id = this.active();
      afterNextRender(
        () => {
          const tab = this.host.nativeElement.querySelector<HTMLElement>(`[data-view="${id}"]`);
          const row = tab?.parentElement;
          if (!tab || !row) return;
          const left = tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
          if (typeof row.scrollTo === 'function') row.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
        },
        { injector }
      );
    });
  }

  /** Shows a view: the conversation closes whichever panel covers it. */
  show(view: RoomViewId): void {
    if (view === this.active()) return;
    const panel = this.sidePanel;
    if (view === 'chat') panel.close();
    else if (view === 'work') panel.openWork(undefined, view);
    else if (view === 'tasks') panel.openTasks(view);
    else if (view === 'decisions') panel.openDecisions(view);
    else if (view === 'documents') panel.openDocuments(view);
    else if (view === 'canvas') panel.openCanvas(undefined, view);
    else panel.openDetails('members', view);
  }

  /** The view beside the one shown, for a sideways swipe across the room; stops at either end of the row. */
  step(by: 1 | -1): void {
    const views = this.views();
    const next = views.findIndex(v => v.id === this.active()) + by;
    if (next >= 0 && next < views.length) this.show(views[next].id);
  }

  /** Arrow keys walk the row, Home and End jump to its ends; the tab that takes focus is shown at once, as tabs do. */
  protected onKeydown(event: KeyboardEvent): void {
    const views = this.views();
    const at = views.findIndex(v => v.id === this.active());
    const rtl = getComputedStyle(this.host.nativeElement).direction === 'rtl';
    const step =
      event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
    const next =
      event.key === 'Home' ? 0 : event.key === 'End' ? views.length - 1 : step ? at + step : -1;
    if (next < 0 || next >= views.length || next === at) return;
    event.preventDefault();
    const id = views[next].id;
    this.show(id);
    queueMicrotask(() => {
      this.host.nativeElement.querySelector<HTMLElement>(`[data-view="${id}"]`)?.focus({ preventScroll: true });
    });
  }
}
