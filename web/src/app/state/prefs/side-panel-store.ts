import { Service, computed, signal } from '@angular/core';
import { readSidePanel, saveSidePanel } from '@domain/browser/prefs';
import type { DetailsTab } from '@domain/browser/work-stream';
import { STORAGE_KEYS } from './storage-names';

export type SidePanelKind = 'none' | 'details' | 'work' | 'tasks' | 'decisions' | 'documents' | 'canvas';

export interface SelectedWorkRef {
  readonly kind: 'task' | 'decision' | 'message';
  readonly key: string;
}

export interface SidePanelState {
  readonly kind: SidePanelKind;
  readonly tab?: DetailsTab;
  readonly canvasId?: string;
  readonly restored?: boolean;
  readonly selectedWork?: SelectedWorkRef;
  readonly opener?: string;
}

const DEFAULT_PANEL: SidePanelState = { kind: 'none' };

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

  /**
   * Restores saved #165 panel state when `wide` (>= 1151px) without ever writing to storage.
   * Deep link `?work=...` overrides on open without overwriting `meshrooms:side-panel` (D16).
   */
  restoreOnOpen(wide: boolean, workParam?: string | null): void {
    const workRef = parseWorkParam(workParam);
    if (workRef) {
      this._panel.set({ kind: 'work', selectedWork: workRef });
      return;
    }

    if (!wide) {
      this._panel.set(DEFAULT_PANEL);
      return;
    }

    const saved = readSidePanel(true);
    if (!saved.panel) {
      let raw: string | null = null;
      try { raw = localStorage.getItem(STORAGE_KEYS.sidePanel); } catch { /* ignore */ }
      if (raw === 'canvas' || raw?.startsWith('canvas:')) {
        const id = raw.slice(7);
        this._panel.set(id ? { kind: 'canvas', canvasId: id, restored: true } : { kind: 'canvas', restored: true });
        return;
      }
      this._panel.set(DEFAULT_PANEL);
      return;
    }
    if (saved.panel === 'details') {
      this._panel.set({ kind: 'details', tab: saved.tab ?? 'members' });
      return;
    }
    this._panel.set({ kind: saved.panel });
  }

  openDetails(tab: DetailsTab = 'members', opener?: string): void {
    this._panel.set({ kind: 'details', tab, ...(opener ? { opener } : {}) });
    saveSidePanel(`details:${tab}`);
  }

  setDetailsTab(tab: DetailsTab): void {
    const current = this._panel();
    this._panel.set({ ...current, kind: 'details', tab });
    saveSidePanel(`details:${tab}`);
  }

  openWork(selectedWork?: SelectedWorkRef, opener?: string): void {
    this._panel.set({
      kind: 'work',
      ...(selectedWork ? { selectedWork } : {}),
      ...(opener ? { opener } : {}),
    });
    saveSidePanel('work');
  }

  openTasks(opener?: string): void {
    this._panel.set({ kind: 'tasks', ...(opener ? { opener } : {}) });
    saveSidePanel('tasks');
  }

  openDecisions(opener?: string): void {
    this._panel.set({ kind: 'decisions', ...(opener ? { opener } : {}) });
    saveSidePanel('decisions');
  }

  /** The room's shared documents (Room VFS). */
  openDocuments(opener?: string): void {
    this._panel.set({ kind: 'documents', ...(opener ? { opener } : {}) });
    saveSidePanel('documents');
  }

  openCanvas(canvasId?: string, opener?: string): void {
    this._panel.set({ kind: 'canvas', ...(canvasId && { canvasId }), ...(opener && { opener }) });
    saveSidePanel(canvasId ? `canvas:${canvasId}` : 'canvas');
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
    saveSidePanel('none');
  }

  closeWithoutSaving(): void {
    this._panel.set(DEFAULT_PANEL);
  }

  resetInMemory(): void {
    this._panel.set(DEFAULT_PANEL);
  }
}
