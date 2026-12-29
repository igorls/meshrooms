import { Service, computed, signal } from '@angular/core';
import { readSidePanel, saveSidePanel } from '@domain/browser/prefs';

/** The Work panel's sections: each opens in the panel, from its first page or from the panel's title. */
export type WorkSection = 'decisions' | 'tasks' | 'documents' | 'canvas';

/**
 * What the Work panel shows, the room's one side panel: its first page (`home`), a section, or one task, decision or
 * message on its own (`work`). `none` is the panel closed.
 */
export type SidePanelKind = 'none' | 'home' | 'work' | WorkSection;

export interface SelectedWorkRef {
  readonly kind: 'task' | 'decision' | 'message';
  readonly key: string;
}

export interface SidePanelState {
  readonly kind: SidePanelKind;
  readonly canvasId?: string;
  /** Opened with the room, not by the person: it takes no focus. */
  readonly restored?: boolean;
  readonly selectedWork?: SelectedWorkRef;
  /** Where the task, decision or message was opened from inside the panel, which its back arrow returns to. */
  readonly from?: 'home' | WorkSection;
  readonly opener?: string;
}

const DEFAULT_PANEL: SidePanelState = { kind: 'none' };

/** Where the back arrow of a task, decision or message leads when it was opened from outside the panel. */
const PARENT_OF: Readonly<Record<SelectedWorkRef['kind'], 'home' | WorkSection>> = {
  task: 'tasks',
  decision: 'decisions',
  message: 'home',
};

function parseWorkParam(raw: string | null | undefined): SelectedWorkRef | undefined {
  if (!raw) return undefined;
  const idx = raw.indexOf(':');
  if (idx <= 0) return undefined;
  const kind = raw.slice(0, idx);
  const key = raw.slice(idx + 1);
  if ((kind === 'task' || kind === 'decision' || kind === 'message') && key.length > 0) {
    return { kind, key };
  }
  return undefined;
}

@Service()
export class SidePanelStore {
  private readonly _panel = signal<SidePanelState>(DEFAULT_PANEL);

  readonly panel = this._panel.asReadonly();
  readonly kind = computed(() => this._panel().kind);
  readonly isOpen = computed(() => this._panel().kind !== 'none');

  /** Where the back arrow leads: the first page from a section; from one task or decision, where it was opened. */
  readonly parent = computed<'home' | WorkSection | null>(() => {
    const panel = this._panel();
    if (panel.kind === 'none' || panel.kind === 'home') return null;
    if (panel.kind !== 'work') return 'home';
    return panel.from ?? (panel.selectedWork ? PARENT_OF[panel.selectedWork.kind] : 'home');
  });

  /**
   * Restores the saved panel when `wide` (>= 1151px) without ever writing to storage; the first page when nothing was
   * saved. Deep link `?work=...` overrides on open without overwriting `meshrooms:side-panel` (D16).
   */
  restoreOnOpen(wide: boolean, workParam?: string | null): void {
    const workRef = parseWorkParam(workParam);
    if (workRef) {
      this._panel.set({ kind: 'work', selectedWork: workRef });
      return;
    }
    const { panel, canvasId } = readSidePanel(wide);
    if (!panel || panel === 'closed') {
      this._panel.set(DEFAULT_PANEL);
      return;
    }
    this._panel.set({ kind: panel, ...(canvasId ? { canvasId } : {}), restored: true });
  }

  /** The Work panel's first page. */
  openHome(opener?: string): void {
    this.show({ kind: 'home' }, opener, 'home');
  }

  /** One task, decision or message; without one, the first page. */
  openWork(selectedWork?: SelectedWorkRef, opener?: string): void {
    if (!selectedWork) {
      this.openHome(opener);
      return;
    }
    const current = this._panel();
    const from = current.kind === 'none' ? undefined : current.kind === 'work' ? current.from : current.kind;
    this.show({ kind: 'work', selectedWork, ...(from ? { from } : {}) }, opener, 'home');
  }

  openTasks(opener?: string): void {
    this.show({ kind: 'tasks' }, opener, 'tasks');
  }

  openDecisions(opener?: string): void {
    this.show({ kind: 'decisions' }, opener, 'decisions');
  }

  /** The room's files: its shared documents (Room VFS), what was shared in the chat, and its repositories. */
  openDocuments(opener?: string): void {
    this.show({ kind: 'documents' }, opener, 'documents');
  }

  openCanvas(canvasId?: string, opener?: string): void {
    this.show({ kind: 'canvas', ...(canvasId && { canvasId }) }, opener, canvasId ? `canvas:${canvasId}` : 'canvas');
  }

  open(place: 'home' | WorkSection, opener?: string): void {
    if (place === 'home') this.openHome(opener);
    else if (place === 'tasks') this.openTasks(opener);
    else if (place === 'decisions') this.openDecisions(opener);
    else if (place === 'documents') this.openDocuments(opener);
    else this.openCanvas(undefined, opener);
  }

  /** The back arrow. */
  back(): void {
    const parent = this.parent();
    if (parent) this.open(parent);
  }

  setCanvasId(canvasId: string): void {
    const cur = this._panel();
    if (cur.kind !== 'canvas' || cur.canvasId === canvasId) return;
    this._panel.set({ ...cur, canvasId, restored: false });
    saveSidePanel(`canvas:${canvasId}`);
  }

  close(): void {
    const opener = this._panel().opener;
    this._panel.set({ kind: 'none', ...(opener ? { opener } : {}) });
    saveSidePanel('closed');
  }

  closeWithoutSaving(): void {
    this._panel.set(DEFAULT_PANEL);
  }

  resetInMemory(): void {
    this._panel.set(DEFAULT_PANEL);
  }

  /** Moving inside the panel keeps what opened it: closing the panel returns the focus there. */
  private show(state: SidePanelState, opener: string | undefined, saved: string): void {
    const current = this._panel();
    const from = opener ?? (current.kind === 'none' ? undefined : current.opener);
    this._panel.set({ ...state, ...(from ? { opener: from } : {}) });
    saveSidePanel(saved);
  }
}
