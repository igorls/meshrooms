import { Component, computed, inject, input, model } from '@angular/core';
import type { AgentLoopGuardPreset } from '@domain/collab';
import { PaneCopy } from '../side-pane/shared/shared';

interface LoopGuardOptionView {
  readonly value: AgentLoopGuardPreset;
  readonly label: string;
  readonly detail: string;
}

@Component({
  selector: 'mr-loop-guard-control',
  templateUrl: './loop-guard-control.html',
  styleUrl: './loop-guard-control.css',
})
export class LoopGuardControl {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly preset = model.required<AgentLoopGuardPreset>();
  readonly disabled = input<boolean>(false);

  protected readonly options = computed<readonly LoopGuardOptionView[]>(() => {
    const g = this.t().roomSettings.rules.loopGuard;
    return [
      { value: 'standard', label: g.standardLabel, detail: g.standardDetail },
      { value: 'extended', label: g.extendedLabel, detail: g.extendedDetail },
      { value: 'off', label: g.offLabel, detail: g.offDetail },
    ];
  });

  protected select(value: AgentLoopGuardPreset): void {
    if (this.disabled() || value === this.preset()) return;
    this.preset.set(value);
  }
}
