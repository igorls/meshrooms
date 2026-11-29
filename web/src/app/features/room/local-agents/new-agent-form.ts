import { ChangeDetectionStrategy, Component, computed, inject, input, model, output, signal } from '@angular/core';
import { Button } from '../../../ui/button/button';
import { Disclosure } from '../../../ui/disclosure/disclosure';
import { Field } from '../../../ui/field/field';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { LocalCopy } from './local-copy';
import type { CreateLocalAgentInput, HarnessId, HarnessScan } from './local-agents.model';

function isSelectable(h: HarnessScan): boolean {
  return h.harness !== 'exec' && h.detected && h.enabled !== false;
}

@Component({
  selector: 'mr-new-agent-form',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Disclosure, Field, Select, Button],
  templateUrl: './new-agent-form.html',
  styleUrl: './new-agent-form.css',
})
export class NewAgentForm {
  private readonly copy = inject(LocalCopy);

  readonly harnesses = input<readonly HarnessScan[]>([]);
  readonly busy = input<boolean>(false);
  readonly open = model<boolean>(false);

  readonly createAgent = output<CreateLocalAgentInput>();

  protected readonly text = this.copy.text;
  protected readonly name = signal('');
  protected readonly model = signal('');
  protected readonly pickedHarness = signal<HarnessId | null>(null);

  protected readonly firstSelectable = computed(
    () => this.harnesses().find(isSelectable)?.harness ?? null
  );

  protected readonly hasSelectableHarness = computed(() => this.firstSelectable() !== null);

  protected readonly hasExecHint = computed(() =>
    this.harnesses().some(h => h.harness === 'exec')
  );

  protected readonly effectiveHarness = computed<HarnessId | null>(() => {
    const picked = this.pickedHarness();
    const list = this.harnesses();
    if (picked) {
      const found = list.find(h => h.harness === picked && isSelectable(h));
      if (found) return found.harness;
    }
    return this.firstSelectable();
  });

  protected readonly selectOptions = computed<readonly SelectOption<HarnessId>[]>(() =>
    this.harnesses().map(h => ({
      value: h.harness,
      label: this.copy.harnessOption(h),
      disabled: !isSelectable(h),
    }))
  );

  protected readonly selectPlaceholder = computed(() => {
    const t = this.text();
    if (this.harnesses().length === 0) return t.harnessSearching;
    if (!this.hasSelectableHarness()) return t.harnessNone;
    return t.harnessLabel;
  });

  protected readonly modelFieldLabel = computed(
    () => `${this.text().modelLabel} ${this.text().modelOptional}`
  );

  protected readonly canSubmit = computed(
    () => this.name().trim().length > 0 && this.effectiveHarness() !== null
  );

  protected onNameInput(event: Event): void {
    this.name.set((event.target as HTMLInputElement).value);
  }

  protected onModelInput(event: Event): void {
    this.model.set((event.target as HTMLInputElement).value);
  }

  protected onHarnessChange(next: HarnessId | null): void {
    if (next) this.pickedHarness.set(next);
  }

  protected submit(event: Event): void {
    event.preventDefault();
    const trimmedName = this.name().trim();
    const harness = this.effectiveHarness();
    if (!trimmedName || !harness || this.busy()) return;
    const trimmedModel = this.model().trim();
    this.createAgent.emit({
      name: trimmedName,
      harness,
      ...(trimmedModel ? { model: trimmedModel } : {}),
    });
    this.name.set('');
    this.model.set('');
    this.open.set(false);
  }
}
