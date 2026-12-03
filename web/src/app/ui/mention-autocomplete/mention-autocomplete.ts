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
import type { MentionOption } from './mention-autocomplete.model';

export const MENTION_MAX_QUERY = 32;

interface MentionState {
  readonly start: number;
  readonly query: string;
  readonly active: number;
}

@Directive({
  selector: 'textarea[mrMentionAutocomplete]',
  exportAs: 'mrMentionAutocomplete',
  host: {
    role: 'combobox',
    'aria-autocomplete': 'list',
    '[attr.aria-expanded]': 'open() || externalExpanded()',
    '[attr.aria-controls]': 'open() ? listId() : externalControls()',
    '[attr.aria-activedescendant]': 'open() ? activeOptionId() : externalActiveDescendant()',
    '(input)': 'onInput()',
    '(click)': 'onSelect()',
    '(keyup)': 'onSelect()',
    '(select)': 'onSelect()',
    '(keydown)': 'onHostKeyDown($event)',
    '(blur)': 'close()',
  },
})
export class MentionAutocomplete {
  private readonly el = inject<ElementRef<HTMLTextAreaElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly options = input.required<readonly MentionOption[]>();
  readonly listId = input<string>('mention-list');
  readonly disabled = input<boolean>(false);
  readonly externalExpanded = input<boolean>(false);
  readonly externalControls = input<string | null>(null);
  readonly externalActiveDescendant = input<string | null>(null);

  readonly chose = output<MentionOption>();
  readonly draftChange = output<string>();

  private readonly state = signal<MentionState | null>(null);
  private lastKeyEvent: KeyboardEvent | null = null;
  private lastKeyHandled = false;

  readonly filteredOptions = computed<readonly MentionOption[]>(() => {
    const s = this.state();
    const list = this.options();
    if (!s) return list;
    const q = s.query.toLowerCase();
    return list.filter(opt => opt.label.toLowerCase().startsWith(q));
  });

  readonly open = computed(
    () => !this.disabled() && this.state() !== null && this.filteredOptions().length > 0
  );

  readonly activeIndex = computed(() => {
    const s = this.state();
    const len = this.filteredOptions().length;
    if (!s || len === 0) return 0;
    return Math.min(Math.max(0, s.active), len - 1);
  });

  readonly activeOptionId = computed(() =>
    this.open() ? `${this.listId()}-option-${String(this.activeIndex())}` : null
  );

  track(text: string, caret: number | null | undefined): void {
    if (this.disabled()) {
      this.state.set(null);
      return;
    }
    const pos = caret ?? text.length;
    const before = text.slice(0, pos);
    const at = before.lastIndexOf('@');
    const query = at >= 0 ? before.slice(at + 1) : '';
    const invalidBefore = at > 0 && /[\p{L}\p{N}_]/u.test(before[at - 1]);
    if (at < 0 || invalidBefore || query.length > MENTION_MAX_QUERY || /\n/.test(query)) {
      this.state.set(null);
      return;
    }
    this.state.update(prev => ({
      start: at,
      query,
      active: prev?.start === at ? prev.active : 0,
    }));
  }

  choose(option: MentionOption): void {
    const textarea = this.el.nativeElement;
    const s = this.state();
    if (!s) return;
    const insert = `@${option.label} `;
    const end = s.start + 1 + s.query.length;
    const nextText = textarea.value.slice(0, s.start) + insert + textarea.value.slice(end);
    const nextCaret = s.start + insert.length;
    textarea.value = nextText;
    textarea.focus();
    textarea.setSelectionRange(nextCaret, nextCaret);
    this.state.set(null);
    this.draftChange.emit(nextText);
    this.chose.emit(option);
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

  start(): void {
    if (this.disabled()) return;
    const textarea = this.el.nativeElement;
    const caret = textarea.selectionStart;
    const before = textarea.value.slice(0, caret);
    const prefix = before && !/\s$/.test(before) ? ' @' : '@';
    const nextText = before + prefix + textarea.value.slice(caret);
    const nextCaret = caret + prefix.length;
    textarea.value = nextText;
    textarea.focus();
    textarea.setSelectionRange(nextCaret, nextCaret);
    this.draftChange.emit(nextText);
    afterNextRender(
      () => {
        if (textarea.value === nextText) {
          textarea.setSelectionRange(nextCaret, nextCaret);
        }
        this.track(textarea.value, textarea.selectionStart);
      },
      { injector: this.injector }
    );
  }

  close(): void {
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

  protected onSelect(): void {
    const textarea = this.el.nativeElement;
    this.track(textarea.value, textarea.selectionStart);
  }
}
