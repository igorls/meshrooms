import {
  Directive,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {
  filterTaskMentionOptions,
  findTaskTrigger,
  type TaskMentionOption,
} from './task-mention.model';

interface TaskMentionState {
  readonly start: number;
  readonly query: string;
  readonly active: number;
}

@Directive({
  selector: 'textarea[mrTaskMentionAutocomplete]',
  exportAs: 'mrTaskMentionAutocomplete',
  host: {
    '(input)': 'onInput()',
    '(click)': 'onSelect()',
    '(keyup)': 'onKeyUp($event)',
    '(select)': 'onSelect()',
    '(keydown)': 'onHostKeyDown($event)',
    '(blur)': 'close()',
  },
})
export class TaskMentionAutocomplete {
  private readonly el = inject<ElementRef<HTMLTextAreaElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly taskOptions = input<readonly TaskMentionOption[]>([]);
  readonly taskListId = input<string>('task-mention-list');
  readonly taskDisabled = input<boolean>(false);
  readonly taskSuppressed = input<boolean>(false);

  readonly taskChose = output<TaskMentionOption>();
  readonly taskDraftChange = output<string>();

  private readonly state = signal<TaskMentionState | null>(null);
  private dismissed: { readonly start: number; readonly query: string } | null = null;
  private lastKeyEvent: KeyboardEvent | null = null;
  private lastKeyHandled = false;

  readonly filteredOptions = computed<readonly TaskMentionOption[]>(() => {
    const s = this.state();
    const list = this.taskOptions();
    if (!s) return [];
    return filterTaskMentionOptions(list, s.query);
  });

  readonly open = computed(
    () =>
      !this.taskDisabled() &&
      !this.taskSuppressed() &&
      this.state() !== null &&
      this.filteredOptions().length > 0
  );

  readonly activeIndex = computed(() => {
    const s = this.state();
    const len = this.filteredOptions().length;
    if (!s || len === 0) return 0;
    return Math.min(Math.max(0, s.active), len - 1);
  });

  readonly activeOptionId = computed(() =>
    this.open() ? `${this.taskListId()}-option-${String(this.activeIndex())}` : null
  );

  track(text: string, caret: number | null | undefined): void {
    if (this.taskDisabled() || this.taskOptions().length === 0) {
      this.state.set(null);
      return;
    }
    const match = findTaskTrigger(text, caret);
    if (!match) {
      this.dismissed = null;
      this.state.set(null);
      return;
    }
    if (
      this.dismissed !== null &&
      this.dismissed.start === match.start &&
      match.query.startsWith(this.dismissed.query)
    ) {
      this.state.set(null);
      return;
    }
    this.dismissed = null;
    this.state.update(prev => ({
      start: match.start,
      query: match.query,
      active: prev?.start === match.start ? prev.active : 0,
    }));
  }

  choose(option: TaskMentionOption): void {
    const textarea = this.el.nativeElement;
    const s = this.state();
    if (!s) return;
    const insert = `${option.insertToken} `;
    const end = s.start + 1 + s.query.length;
    const nextText = textarea.value.slice(0, s.start) + insert + textarea.value.slice(end);
    const nextCaret = s.start + insert.length;
    textarea.value = nextText;
    textarea.focus();
    textarea.setSelectionRange(nextCaret, nextCaret);
    this.dismissed = null;
    this.state.set(null);
    this.taskDraftChange.emit(nextText);
    this.taskChose.emit(option);
    afterNextRender(
      () => {
        if (textarea.value === nextText) {
          textarea.focus();
          textarea.setSelectionRange(nextCaret, nextCaret);
        }
      },
      { injector: this.injector }
    );
  }

  close(): void {
    this.dismissed = null;
    this.state.set(null);
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (this.lastKeyEvent === event) {
      return this.lastKeyHandled;
    }
    this.lastKeyEvent = event;

    if (!this.open()) {
      this.lastKeyHandled = false;
      return false;
    }
    const opts = this.filteredOptions();
    const s = this.state();
    if (!s) {
      this.lastKeyHandled = false;
      return false;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (this.activeIndex() + step + opts.length) % opts.length;
      this.state.set({ ...s, active: next });
      this.lastKeyHandled = true;
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const target = opts.at(this.activeIndex());
      if (target) this.choose(target);
      this.lastKeyHandled = true;
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.dismissed = { start: s.start, query: s.query };
      this.state.set(null);
      this.lastKeyHandled = true;
      return true;
    }
    this.lastKeyHandled = false;
    return false;
  }

  protected onHostKeyDown(event: KeyboardEvent): void {
    this.handleKeyDown(event);
  }

  protected onInput(): void {
    const textarea = this.el.nativeElement;
    this.track(textarea.value, textarea.selectionStart);
  }

  protected onKeyUp(event: KeyboardEvent): void {
    if (event.key === 'Escape' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      return;
    }
    this.onSelect();
  }

  protected onSelect(): void {
    const textarea = this.el.nativeElement;
    this.track(textarea.value, textarea.selectionStart);
  }
}
