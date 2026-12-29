import { Component, computed, inject, viewChild } from '@angular/core';
import { SidePanelStore, type SidePanelKind, type WorkSection } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { MenuEntry } from '../../../ui/menu/menu-entry';
import { MenuOpener } from '../../../ui/menu/menu-opener';
import { MenuPanel } from '../../../ui/menu/menu-panel';
import { Popover } from '../../../ui/popover/popover';
import { PaneCopy } from './pane-copy';
import { WorkSections } from './work-sections';

const SECTIONS: ReadonlySet<SidePanelKind> = new Set<SidePanelKind>(['decisions', 'tasks', 'documents', 'canvas']);

/**
 * The start of a Work section's header: the way back, and the section's name, which lists the other sections. A task, a
 * decision or a message on its own has the same one, and there the way back leads to where it was opened.
 */
@Component({
  selector: 'mr-work-nav',
  imports: [Button, Icon, MenuEntry, MenuOpener, MenuPanel, Popover],
  templateUrl: './work-nav.html',
  styleUrl: './work-nav.css',
  host: { '[class.is-detail]': "sidePanel.kind() === 'work'" },
})
export class WorkNav {
  private readonly paneCopy = inject(PaneCopy);
  private readonly board = inject(BoardStore, { optional: true });
  private readonly decisions = inject(DecisionsStore, { optional: true });
  protected readonly sections = inject(WorkSections);
  protected readonly sidePanel = inject(SidePanelStore);
  protected readonly t = this.paneCopy.text;
  protected readonly menuPanel = viewChild(MenuPanel<WorkSection>);

  protected readonly title = computed(() => {
    const panel = this.sidePanel.panel();
    const w = this.t().work;
    if (panel.kind === 'work') return w[panel.selectedWork?.kind ?? 'task'];
    return SECTIONS.has(panel.kind) ? this.sections.label(panel.kind as WorkSection) : w.title;
  });

  protected readonly backLabel = computed(() =>
    this.paneCopy.format(this.t().work.back, { place: this.sections.label(this.sidePanel.parent() ?? 'home') })
  );

  protected countOf(section: WorkSection): number {
    if (section === 'tasks') return this.board?.openCount() ?? 0;
    return section === 'decisions' ? (this.decisions?.openCount() ?? 0) : 0;
  }

  protected onPicked(section: unknown): void {
    if (section !== this.sidePanel.kind()) this.sidePanel.open(section as WorkSection);
  }
}
