import { Component, inject, input, output } from '@angular/core';
import { SidePanel } from '../../../ui/side-panel/side-panel';
import { PaneCopy } from '../side-pane/pane-copy';
import { WorkNav } from '../side-pane/work-nav';

/**
 * The room's documents and canvas are not shared with this device yet (history for newcomers off, roster-workspace.ts):
 * said plainly, with no spinner, no error and no empty editor. Loaded only when it shows (`@defer`), so it weighs
 * nothing on the panels that hold the documents and canvas.
 */
@Component({
  selector: 'mr-workspace-not-shared',
  imports: [SidePanel, WorkNav],
  templateUrl: './workspace-not-shared.html',
  styleUrl: './workspace-not-shared.css',
})
export class WorkspaceNotShared {
  protected readonly t = inject(PaneCopy).text;
  /** Shown in place of the Canvas panel: it brings the panel's frame with it. Inside Files it is the panel's body. */
  readonly framed = input<boolean>(false);
  readonly closed = output();
}
