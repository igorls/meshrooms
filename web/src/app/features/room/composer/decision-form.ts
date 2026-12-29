import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormField, form, validate } from '@angular/forms/signals';
import { MAX_OPTIONS, type DecisionDraft, type DecisionMode } from '@domain/browser/decisions';
import type { DecisionRules } from '@domain/browser/decision-rules';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { SegmentedRadio, type SegmentedRadioOption } from '../../../ui/segmented-radio/segmented-radio';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';

type DeadlineChoice = 'none' | '15m' | '1h' | '1d';

const DEADLINE_MINUTES: Record<DeadlineChoice, number> = {
  none: 0,
  '15m': 15,
  '1h': 60,
  '1d': 1440,
};

@Component({
  selector: 'mr-decision-form',
  imports: [FormField, Button, CheckboxRow, Field, Icon, SegmentedRadio, Select],
  templateUrl: './decision-form.html',
  styleUrl: './decision-form.css',
})
export class DecisionForm {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');
  protected readonly common = this.copy.select('common');

  private readonly questionInput = viewChild<ElementRef<HTMLInputElement>>('questionInput');

  readonly agentsCount = input<number>(0);
  readonly busy = input<boolean>(false);
  /** The host's rules for when decisions close: what a decision with no deadline of its own follows. */
  readonly rules = input<DecisionRules | undefined>(undefined);

  readonly submitDecision = output<DecisionDraft>();
  readonly cancelled = output();

  protected readonly maxOptions = MAX_OPTIONS;
  protected readonly mode = signal<DecisionMode>('choice');
  protected readonly multiSelect = signal(false);
  protected readonly options = signal<readonly string[]>(['', '']);
  protected readonly askAgents = linkedSignal(() => this.agentsCount() > 0);
  protected readonly deadline = signal<DeadlineChoice>('none');

  protected readonly model = signal({
    question: '',
    context: '',
  });

  protected readonly decisionForm = form(this.model, path => {
    validate(path.question, ({ value }) => {
      if (!value().trim()) {
        return { kind: 'required', message: this.text().decisionForm.questionRequired };
      }
      return undefined;
    });
  });

  protected readonly modeOptions = computed<readonly SegmentedRadioOption<DecisionMode>[]>(() => {
    const df = this.text().decisionForm;
    return [
      { value: 'choice', label: df.modeChoice },
      { value: 'plan-review', label: df.modePlanReview },
    ];
  });

  protected readonly deadlineOptions = computed<readonly SelectOption<DeadlineChoice>[]>(() => {
    const df = this.text().decisionForm;
    return [
      { value: 'none', label: this.ruleLabel() },
      { value: '15m', label: df.deadline15m },
      { value: '1h', label: df.deadline1h },
      { value: '1d', label: df.deadline1d },
    ];
  });

  private ruleLabel(): string {
    const df = this.text().decisionForm;
    const rules = this.rules();
    const byDeadline: Partial<Record<number, string>> = {
      1: df.deadlineRoom1h, 24: df.deadlineRoom1d, 72: df.deadlineRoom3d, 168: df.deadlineRoom7d,
    };
    const deadline = rules?.closeAfterHours === undefined ? undefined : byDeadline[rules.closeAfterHours];
    if (deadline) return deadline;
    return rules?.minVotes === undefined ? df.deadlineNone : this.copy.plural(df.deadlineRoomVotes, rules.minVotes);
  }

  protected readonly filledOptions = computed(() =>
    this.options()
      .map(o => o.trim())
      .filter(Boolean)
  );

  protected readonly canSubmit = computed(() => {
    if (!this.model().question.trim()) return false;
    if (this.mode() === 'plan-review') return true;
    const filled = this.filledOptions();
    return filled.length >= 2 && new Set(filled).size === filled.length;
  });

  constructor() {
    afterNextRender(() => {
      this.questionInput()?.nativeElement.focus();
    });
  }

  protected setOption(index: number, event: Event): void {
    const val = (event.target as HTMLInputElement).value;
    this.options.update(list => list.map((item, i) => (i === index ? val : item)));
  }

  protected addOption(): void {
    if (this.options().length >= MAX_OPTIONS) return;
    this.options.update(list => [...list, '']);
  }

  protected removeOption(index: number): void {
    if (this.options().length <= 2) return;
    this.options.update(list => list.filter((_, i) => i !== index));
  }

  protected optionLabel(index: number): string {
    return this.copy.format(this.text().decisionForm.optionLabel, { n: index + 1 });
  }

  protected optionRemoveAria(index: number): string {
    return this.copy.format(this.text().decisionForm.optionRemoveAria, { n: index + 1 });
  }

  protected onSubmit(event: SubmitEvent): void {
    event.preventDefault();
    if (!this.canSubmit() || this.busy()) return;
    const mins = DEADLINE_MINUTES[this.deadline()];
    const multiSelect = this.mode() === 'choice' && this.multiSelect();
    this.submitDecision.emit({
      question: this.model().question.trim(),
      context: this.model().context.trim(),
      mode: this.mode(),
      ...(multiSelect ? { multiSelect: true } : {}),
      options: this.filledOptions(),
      askAgents: this.askAgents(),
      closesAt: mins > 0 ? Date.now() + mins * 60_000 : null,
    });
  }
}
