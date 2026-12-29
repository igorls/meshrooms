import { Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import {
  activeRoleLease,
  eligibleCuratorIds,
  type CuratorSetting,
  type RoleLease,
  type RoleMode,
  type RoleOptIn,
} from '@domain/browser/roles';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { PaneCopy } from '../side-pane/shared/shared';

interface CuratorModeOptionView {
  readonly value: RoleMode;
  readonly label: string;
  readonly detail: string;
}

@Component({
  selector: 'mr-curator-control',
  imports: [Select],
  templateUrl: './curator-control.html',
  styleUrl: './curator-control.css',
})
export class CuratorControl {
  private readonly paneCopy = inject(PaneCopy);
  protected readonly t = this.paneCopy.text;

  readonly setting = input.required<CuratorSetting>();
  readonly agents = input<readonly BrowserMember[]>([]);
  readonly roleLeases = input<readonly RoleLease[]>([]);
  readonly roleOptIns = input<readonly RoleOptIn[]>([]);
  readonly now = input<number>(Date.now());
  readonly disabled = input<boolean>(false);
  /** Bumped by the parent when a settings request fails so local manual-draft state resets cleanly. */
  readonly resetNonce = input<number>(0);

  readonly curatorChange = output<CuratorSetting>();

  protected readonly draftManual = linkedSignal({
    source: () => ({ setting: this.setting(), nonce: this.resetNonce() }),
    computation: () => false,
  });

  protected readonly mode = computed<RoleMode>(() =>
    this.draftManual() ? 'manual' : this.setting().mode
  );

  protected readonly activeLease = computed(() =>
    activeRoleLease(this.roleLeases(), 'curator', this.now())
  );

  protected readonly activeHolderName = computed<string | null>(() => {
    const lease = this.activeLease();
    if (!lease) return null;
    return this.agents().find(a => a.id === lease.memberId)?.name ?? null;
  });

  protected readonly optedInCount = computed(() =>
    eligibleCuratorIds(this.agents(), this.roleOptIns(), { mode: 'auto' }).length
  );

  protected readonly agentOptions = computed<readonly SelectOption[]>(() =>
    this.agents().map(a => ({ value: a.id, label: a.name }))
  );

  protected readonly manualAgentId = computed<string | null>(() => {
    const s = this.setting();
    if (s.mode !== 'manual' || !s.memberId) return null;
    return this.agents().some(a => a.id === s.memberId) ? s.memberId : null;
  });

  protected readonly options = computed<readonly CuratorModeOptionView[]>(() => {
    const c = this.t().roomSettings.rules.curator;
    return [
      { value: 'off', label: c.offLabel, detail: c.offDetail },
      { value: 'auto', label: c.autoLabel, detail: c.autoDetail },
      { value: 'manual', label: c.manualLabel, detail: c.manualDetail },
    ];
  });

  protected readonly autoStatus = computed<{ readonly text: string; readonly vacant: boolean } | null>(() => {
    if (this.mode() !== 'auto') return null;
    const c = this.t().roomSettings.rules.curator;
    const count = this.optedInCount();
    const optedIn = this.paneCopy.plural(c.optedInCount, count);
    const holder = this.activeHolderName();
    if (holder) {
      return {
        text: this.paneCopy.format(c.autoActiveStatus, { name: holder, optedIn }),
        vacant: false,
      };
    }
    if (count === 0) {
      return { text: c.autoVacantEmpty, vacant: true };
    }
    return {
      text: this.paneCopy.format(c.autoVacantStatus, { optedIn }),
      vacant: true,
    };
  });

  protected selectMode(nextMode: RoleMode): void {
    if (this.disabled() || nextMode === this.mode()) return;
    if (nextMode === 'manual') {
      // Open the agent picker without auto-pinning any agent; only persist on explicit choice.
      this.draftManual.set(true);
      return;
    }
    this.draftManual.set(false);
    if (nextMode !== this.setting().mode) {
      this.curatorChange.emit({ mode: nextMode });
    }
  }

  protected onManualAgentChange(memberId: string | null): void {
    if (this.disabled() || !memberId) return;
    if (this.setting().mode === 'manual' && this.setting().memberId === memberId) return;
    this.curatorChange.emit({ mode: 'manual', memberId });
  }
}
