import { Listbox, Option } from '@angular/aria/listbox';
import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, inject, signal } from '@angular/core';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { LocalAgentsStore } from '../../../state/local/local-agents-store';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor, type AgentMarkId } from '../../../ui/agent-mark/agent-marks';
import { Button } from '../../../ui/button/button';
import { DIALOG_REF, type DialogRef, type DialogService } from '../../../ui/dialog/dialog';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { LocalCopy } from './local-copy';
import type { HarnessId, HarnessScan, LocalAgent } from './local-agents.model';

const TITLE_ID = 'mr-new-agent-title';

/** Opens the new-agent dialog; it resolves with the agent made, or `undefined` when it was closed. The `local` copy must be loaded. */
export function openNewAgentDialog(dialogs: DialogService): DialogRef<LocalAgent | undefined> {
  return dialogs.open<NewAgentDialog, undefined, LocalAgent | undefined>(NewAgentDialog, {
    size: 'form',
    presentation: 'sheet-compact',
    labelledBy: TITLE_ID,
  });
}

function isSelectable(h: HarnessScan): boolean {
  return h.harness !== 'exec' && h.detected && h.enabled !== false;
}

interface AppChoice {
  readonly id: HarnessId;
  readonly label: string;
  readonly status: string;
  readonly mark: AgentMarkId | null;
  readonly disabled: boolean;
}

/** Make an agent on this computer: pick the agent app it runs in, name it, and optionally pin a model. */
@Component({
  selector: 'mr-new-agent-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [LocalCopy],
  imports: [Listbox, Option, AgentMark, Button, Field, Icon, Notice],
  templateUrl: './new-agent-dialog.html',
  styleUrl: './new-agent-dialog.css',
})
export class NewAgentDialog {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly ref = inject<DialogRef<LocalAgent | undefined>>(DIALOG_REF);
  private readonly store = inject(LocalAgentsStore);
  private readonly copy = inject(LocalCopy);
  private readonly errorCopy = inject(ErrorCopy);

  protected readonly titleId = TITLE_ID;
  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;

  protected readonly name = signal('');
  protected readonly model = signal('');
  protected readonly picked = signal<HarnessId | null>(null);
  protected readonly creating = signal(false);
  protected readonly errorMessage = signal<string | null>(null);

  protected readonly harnesses = this.store.harnesses;
  /** The apps on this computer are read again each time the dialog opens; until then, the list it has is shown. */
  private readonly scanned = signal(false);
  protected readonly searching = computed(() => this.harnesses().length === 0 && !this.scanned());

  protected readonly choices = computed<readonly AppChoice[]>(() => {
    const t = this.text().newAgent;
    return this.harnesses().map(h => ({
      id: h.harness,
      label: h.label,
      status: this.statusFor(h, t),
      mark: agentMarkFor(h.harness) ?? agentMarkFor(h.label),
      disabled: !isSelectable(h),
    }));
  });

  protected readonly hasSelectable = computed(() => this.harnesses().some(isSelectable));

  protected readonly harness = computed<HarnessId | null>(() => {
    const list = this.harnesses();
    const picked = this.picked();
    if (picked && list.some(h => h.harness === picked && isSelectable(h))) return picked;
    return list.find(isSelectable)?.harness ?? null;
  });

  protected readonly current = computed(() => this.choices().find(choice => choice.id === this.harness()) ?? null);

  protected readonly selected = computed<HarnessId[]>(() => {
    const id = this.harness();
    return id ? [id] : [];
  });

  /** The name used when the field is left blank: the app's own name, numbered past the agents already here. */
  protected readonly suggestedName = computed(() => {
    const id = this.harness();
    const base = this.harnesses().find(h => h.harness === id)?.label ?? '';
    if (!base) return '';
    const taken = new Set(this.store.agents().map(a => a.name.trim().toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    let n = 2;
    while (taken.has(`${base} ${String(n)}`.toLowerCase())) n++;
    return `${base} ${String(n)}`;
  });

  protected readonly nameHint = computed(() => {
    const suggested = this.suggestedName();
    return suggested ? this.copy.format(this.text().newAgent.nameHint, { name: suggested }) : null;
  });

  protected readonly canSubmit = computed(
    () => !this.creating() && this.harness() !== null && (this.name().trim() || this.suggestedName()) !== ''
  );

  constructor() {
    void this.store.refreshHarnesses().finally(() => {
      this.scanned.set(true);
    });
    afterNextRender(() => {
      this.host.nativeElement.querySelector<HTMLInputElement>('input[name="agent-name"]')?.focus({ preventScroll: true });
    });
  }

  private statusFor(h: HarnessScan, t: ReturnType<LocalCopy['text']>['newAgent']): string {
    if (h.harness === 'exec') return t.appInMeshrooms;
    if (!h.detected) return t.appNotFound;
    if (h.enabled === false) return t.appNotAvailable;
    if (!h.sessionsAvailable && h.reason) {
      return this.copy.format(t.appReadyWithReason, { reason: this.copy.reasonText(h.reason) ?? h.reason });
    }
    return t.appReady;
  }

  protected onPick(next: readonly HarnessId[]): void {
    const id = next.at(0);
    if (id) this.picked.set(id);
  }

  protected onNameInput(event: Event): void {
    this.name.set((event.target as HTMLInputElement).value);
  }

  protected onModelInput(event: Event): void {
    this.model.set((event.target as HTMLInputElement).value);
  }

  /** Closing is not leaving a field: a press on the close button keeps focus where it is. */
  protected keepFocus(event: Event): void {
    event.preventDefault();
  }

  protected close(): void {
    this.ref.close();
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const harness = this.harness();
    const name = this.name().trim() || this.suggestedName();
    if (!harness || !name || this.creating()) return;
    const model = this.model().trim();
    this.creating.set(true);
    this.errorMessage.set(null);
    try {
      const created = await this.store.createAgent({ name, harness, ...(model ? { model } : {}) });
      if (created) {
        this.ref.close(created);
        return;
      }
      const error = this.store.error();
      this.errorMessage.set(error ? this.errorCopy.messageFor(error, this.text().newAgent.failed) : this.text().newAgent.failed);
    } finally {
      this.creating.set(false);
    }
  }
}
