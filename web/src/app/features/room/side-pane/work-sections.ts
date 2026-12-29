import { Service, computed, inject } from '@angular/core';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { WorkSection } from '../../../state/prefs/side-panel-store';
import type { IconName } from '../../../ui/icon/icons';
import { PaneCopy } from './pane-copy';

export interface WorkSectionItem {
  readonly id: WorkSection;
  readonly label: string;
  readonly icon: IconName;
}

/** The Work panel's sections, in the one order they are always listed in: they never move as the room fills up. */
@Service()
export class WorkSections {
  private readonly paneCopy = inject(PaneCopy);
  /** Canvas is offered only where this data plane runs shared canvases. */
  private readonly canvas = !!inject(DATA_PLANE).canvasAdapter;

  readonly items = computed<readonly WorkSectionItem[]>(() => {
    const h = this.paneCopy.room().header;
    return [
      { id: 'decisions', label: h.decisions, icon: 'vote' },
      { id: 'tasks', label: h.tasks, icon: 'tasks' },
      { id: 'documents', label: h.files, icon: 'file' },
      ...(this.canvas ? [{ id: 'canvas', label: h.canvas, icon: 'canvas' } as const] : []),
    ];
  });

  label(place: 'home' | WorkSection): string {
    return this.items().find(item => item.id === place)?.label ?? this.paneCopy.text().work.title;
  }
}
