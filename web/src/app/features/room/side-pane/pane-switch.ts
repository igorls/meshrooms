import { Component, computed, inject, model } from '@angular/core';
import { TabSwitch, type TabSwitchOption } from '../../../ui/tab-switch/tab-switch';
import { PaneCopy } from './shared/shared';

export type SidePaneTab = 'work' | 'room';

@Component({
  selector: 'mr-pane-switch',
  imports: [TabSwitch],
  templateUrl: './pane-switch.html',
  styleUrl: './pane-switch.css',
})
export class PaneSwitch {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly value = model.required<SidePaneTab>();

  protected readonly options = computed<readonly TabSwitchOption<SidePaneTab>[]>(() => {
    const sp = this.t().sidePane;
    return [
      { value: 'work', label: sp.thisWorkTab },
      { value: 'room', label: sp.roomDetailsTab },
    ];
  });
}
