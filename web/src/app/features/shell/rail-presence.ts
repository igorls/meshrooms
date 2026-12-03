import { Component, computed, inject, input, output } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { Tooltip } from '../../ui/tooltip/tooltip';

/** An agent in the open room, as the rail shows it. `note` is the agent's own one-line status (user content). */
export interface RailAgent {
  readonly id: string;
  readonly name: string;
  readonly working: boolean;
  readonly note?: string;
}

/** Rows shown for working agents before the rest fold into "+N more working". */
export const RAIL_WORKING_ROWS = 3;

/** "Active in room": agents actively working right now. Collapses cleanly when nobody is working. Opens the Mesh. */
@Component({
  selector: 'mr-rail-presence',
  imports: [Tooltip],
  templateUrl: './rail-presence.html',
  styleUrl: './rail-presence.css',
  host: { class: 'mr-rail-presence' },
})
export class RailPresence {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');

  readonly agents = input.required<readonly RailAgent[]>();

  readonly openMesh = output();

  protected readonly working = computed(() => this.agents().filter(a => a.working));
  protected readonly shownWorking = computed(() => this.working().slice(0, RAIL_WORKING_ROWS));

  protected readonly moreWorking = computed(() => {
    const extra = this.working().length - RAIL_WORKING_ROWS;
    return extra > 0 ? this.copy.plural(this.text().shell.moreWorking, extra) : null;
  });

  protected requestMesh(): void {
    this.openMesh.emit();
  }
}
