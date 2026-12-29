import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { cleanDisplayName, confusableSkeleton, foldDisplayName, isReservedDisplayName, type BrowserMember } from '@domain/browser/protocol';
import { MAX_AGENT_NAME } from '@domain/browser/rename-state';
import { Button } from '../../../ui/button/button';
import { PaneCopy } from '../side-pane/shared/shared';

@Component({
  selector: 'mr-agent-rename',
  imports: [Button],
  templateUrl: './agent-rename.html',
  styleUrl: './agent-rename.css',
  host: {
    '(keydown.escape)': 'onEscape($event)',
  },
})
export class AgentRename {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  protected readonly t = this.paneCopy.text;
  protected readonly common = this.paneCopy.common;

  readonly member = input.required<BrowserMember>();
  readonly members = input.required<readonly BrowserMember[]>();
  readonly reserved = input<readonly string[]>([]);
  readonly disabled = input<boolean>(false);
  readonly startOpen = input<boolean>(false);
  readonly submitting = input<boolean>(false);
  readonly submitError = input<string | null>(null);

  readonly renameRequested = output<string>();
  readonly closed = output();

  protected readonly open = signal(false);
  protected readonly draft = signal('');
  protected readonly localError = signal<string | null>(null);

  private readonly inputEl = viewChild<ElementRef<HTMLInputElement>>('nameInput');
  protected readonly maxLen = MAX_AGENT_NAME;
  protected readonly hintId = computed(() => `agent-rename-hint-${this.member().id}`);
  protected readonly errorId = computed(() => `agent-rename-error-${this.member().id}`);

  protected readonly buttonAriaLabel = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.rename.buttonLabel, {
      name: this.member().name,
    })
  );

  protected readonly fieldLabel = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.rename.fieldLabel, {
      name: this.member().name,
    })
  );

  protected readonly hintText = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.rename.hint, { max: MAX_AGENT_NAME })
  );

  protected readonly displayError = computed(() => this.localError() ?? this.submitError());

  private initializedOpen = false;

  constructor() {
    effect(() => {
      if (this.startOpen() && !this.initializedOpen) {
        this.initializedOpen = true;
        this.beginRename();
      }
    });
  }

  protected beginRename(): void {
    this.draft.set(this.member().name);
    this.localError.set(null);
    this.open.set(true);
    afterNextRender(
      () => {
        const el = this.inputEl()?.nativeElement;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.select();
      },
      { injector: this.injector }
    );
  }

  protected onDraftInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
    if (this.localError()) {
      this.localError.set(null);
    }
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    if (this.disabled() || this.submitting()) return;
    const cleaned = cleanDisplayName(this.draft());
    const validation = this.validate(cleaned);
    if (validation) {
      this.localError.set(validation);
      this.inputEl()?.nativeElement.focus({ preventScroll: true });
      return;
    }
    this.renameRequested.emit(cleaned);
  }

  protected closeForm(): void {
    this.open.set(false);
    this.localError.set(null);
    this.closed.emit();
  }

  protected onEscape(event: Event): void {
    if (!this.open()) return;
    event.stopPropagation();
    this.closeForm();
  }

  private validate(cleaned: string): string | null {
    const r = this.t().roomSettings.members.rename;
    if (!cleaned) return r.errorEmpty;
    if (cleaned.length > MAX_AGENT_NAME) {
      return this.paneCopy.format(r.errorTooLong, { max: MAX_AGENT_NAME });
    }
    const folded = foldDisplayName(cleaned);
    const skeleton = confusableSkeleton(cleaned);
    if (folded === 'agents' || skeleton === 'agents') return r.errorReserved;
    if (isReservedDisplayName(cleaned)) return r.errorReservedName;
    if (cleaned === this.member().name) return r.errorUnchanged;
    const collides = (other: string) => foldDisplayName(other) === folded || confusableSkeleton(other) === skeleton;
    const taken =
      this.members().some(m => m.id !== this.member().id && collides(m.name)) ||
      this.reserved().some(collides);
    if (taken) return r.errorTaken;
    return null;
  }
}
