import { Component, computed, inject, input, model } from '@angular/core';
import type { Floor } from '@domain/collab';
import { PaneCopy } from '../side-pane/shared/shared';

interface FloorOptionView {
  readonly value: Floor;
  readonly label: string;
  readonly detail: string;
}

@Component({
  selector: 'mr-floor-control',
  templateUrl: './floor-control.html',
  styleUrl: './floor-control.css',
})
export class FloorControl {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly floor = model.required<Floor>();
  readonly disabled = input<boolean>(false);

  protected readonly options = computed<readonly FloorOptionView[]>(() => {
    const f = this.t().roomSettings.rules.floors;
    return [
      { value: 'humans-first', label: f.humansFirstLabel, detail: f.humansFirstDetail },
      { value: 'people-and-agents', label: f.peopleAndAgentsLabel, detail: f.peopleAndAgentsDetail },
      { value: 'open', label: f.openLabel, detail: f.openDetail },
    ];
  });

  protected select(value: Floor): void {
    if (this.disabled() || value === this.floor()) return;
    this.floor.set(value);
  }
}
