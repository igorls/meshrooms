import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { parseMarkdown } from '@domain/markdown';
import { Frames } from '../../../platform/frames';
import { Button } from '../../../ui/button/button';
import { Markdown } from '../../../ui/markdown/markdown';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { PaneCopy } from '../side-pane/shared/shared';
import {
  caretPosition,
  continueBlock,
  indentList,
  mdCommand,
  wordCount,
  type MdCommand,
  type TextEdit,
} from './markdown-commands';

export type WriterMode = 'write' | 'split' | 'preview';

export interface Caret {
  readonly start: number;
  readonly end: number;
}

/**
 * The writer's own icons, drawn like the app's (24-unit box, round strokes). They live here rather than in the shared
 * set so they load with the editor, not with every page. `mirrored`: flipped in right-to-left text.
 */
const GLYPHS = {
  heading: { paths: ['M6 4v16', 'M18 4v16', 'M6 12h12'] },
  bold: { paths: ['M7 5h6a3.5 3.5 0 0 1 0 7H7z', 'M7 12h7a3.5 3.5 0 0 1 0 7H7z'] },
  italic: { paths: ['M19 4h-9', 'M14 20H5', 'M15 4 9 20'] },
  code: { paths: ['m16 18 6-6-6-6', 'm8 6-6 6 6 6'] },
  link: { paths: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'] },
  bullet: { paths: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4.5 6h.01', 'M4.5 12h.01', 'M4.5 18h.01'], mirrored: true },
  number: { paths: ['M10 6h10', 'M10 12h10', 'M10 18h10', 'M4 4h1.5v5', 'M7 20H4l2.6-3a1.5 1.5 0 1 0-2.4-1.8'], mirrored: true },
  task: { paths: ['m3 6.5 2 2 3.5-3.5', 'm3 15.5 2 2 3.5-3.5', 'M12 7.5h9', 'M12 16.5h9'], mirrored: true },
  quote: { paths: ['M4 5v14', 'M9 8h11', 'M9 12h11', 'M9 16h7'], mirrored: true },
  codeBlock: { paths: ['M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'm10 9-2.5 3 2.5 3', 'm14 9 2.5 3-2.5 3'] },
  table: { paths: ['M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M3 10h18', 'M10 10v10'] },
  rule: { paths: ['M3 12h18', 'M3 9v6', 'M21 9v6'] },
  expand: { paths: ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'] },
  collapse: { paths: ['M4 14h6v6', 'M20 10h-6V4', 'M14 10l7-7', 'M3 21l7-7'] },
} satisfies Record<MdCommand | 'expand' | 'collapse', { paths: readonly string[]; mirrored?: boolean }>;

interface FormatTool {
  readonly command: MdCommand;
  /** The key that runs it with Ctrl or ⌘. */
  readonly key?: string;
}

/** The toolbar, in groups: inline marks, lines, blocks. */
const TOOLS: readonly (readonly FormatTool[])[] = [
  [{ command: 'heading' }, { command: 'bold', key: 'B' }, { command: 'italic', key: 'I' }, { command: 'code', key: 'E' }, { command: 'link', key: 'K' }],
  [{ command: 'bullet' }, { command: 'number' }, { command: 'task' }, { command: 'quote' }],
  [{ command: 'codeBlock' }, { command: 'table' }, { command: 'rule' }],
];

const SHORTCUTS: Partial<Record<string, MdCommand>> = { b: 'bold', i: 'italic', e: 'code', k: 'link' };

/** About how many words a minute a person reads a document. */
const READING_PACE = 220;

/**
 * Where a document's text is written. Markdown gets a toolbar and shortcuts that edit the text the way typing would
 * (so Undo takes them back), lists that carry on when Enter is pressed, and a preview drawn by the room's own renderer:
 * beside the text, or instead of it. Any other document is plain text. The text is the editor's: this only shows it
 * and reports each change.
 */
@Component({
  selector: 'mr-doc-writer',
  imports: [Button, Markdown, SegmentedToggle, NgTemplateOutlet],
  templateUrl: './doc-writer.html',
  styleUrl: './doc-writer.css',
  host: { '(keydown)': 'onHostKeydown($event)' },
})
export class DocWriter {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly frames = inject(Frames);
  protected readonly t = this.paneCopy.text;

  readonly text = input.required<string>();
  readonly path = input.required<string>();
  readonly markdown = input(false);
  readonly dirty = input(false);
  /** Open over the room, with room for the text and its preview side by side. */
  readonly wide = input(false);
  /** Whether it can open wide (not on a phone, where the panel is the screen already). */
  readonly canWiden = input(false);
  /** Where the caret goes when this opens: the editor keeps it while switching between the panel and wide. */
  readonly caret = input<Caret | null>(null);
  readonly mode = model<WriterMode>('write');

  readonly edited = output<string>();
  readonly saveRequested = output();
  readonly widen = output();
  readonly caretChange = output<Caret>();

  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');
  private readonly previewEl = viewChild<ElementRef<HTMLElement>>('preview');

  protected readonly tools = TOOLS;
  /** The toolbar is one tab stop: the arrows move between its buttons, and this one takes Tab. */
  protected readonly toolStop = signal<MdCommand>('heading');
  protected readonly glyphs: Record<string, { readonly paths: readonly string[]; readonly mirrored?: boolean }> = GLYPHS;
  protected readonly mod = /Mac|iPhone|iPad/.test(inject(DOCUMENT).defaultView?.navigator.platform ?? '') ? '⌘' : 'Ctrl+';

  /** Split needs the width: in the panel it reads as Write. */
  protected readonly shown = computed<WriterMode>(() => {
    if (!this.markdown()) return 'write';
    const mode = this.mode();
    return mode === 'split' && !this.wide() ? 'write' : mode;
  });

  protected readonly modeOptions = computed<readonly SegmentedToggleOption<WriterMode>[]>(() => {
    const w = this.t().documents.writer;
    const options: SegmentedToggleOption<WriterMode>[] = [{ value: 'write', label: w.write }];
    if (this.wide()) options.push({ value: 'split', label: w.split });
    options.push({ value: 'preview', label: w.preview });
    return options;
  });

  /** The text the preview shows: it follows typing a frame behind, so keys pressed together redraw it once. */
  private readonly previewText = signal<string | null>(null);
  protected readonly blocks = computed(() => parseMarkdown(this.previewText() ?? ''));
  protected readonly empty = computed(() => !(this.previewText() ?? '').trim());

  private readonly at = signal<Caret>({ start: 0, end: 0 });
  protected readonly words = computed(() => wordCount(this.text()));
  protected readonly stats = computed(() => {
    const w = this.t().documents.writer, words = this.words();
    const parts = [this.paneCopy.plural(w.words, words)];
    if (this.markdown() && words > 0) parts.push(this.paneCopy.plural(w.minutes, Math.max(1, Math.round(words / READING_PACE))));
    return parts;
  });
  protected readonly position = computed(() => {
    const { line, column } = caretPosition(this.text(), this.at().end);
    return this.paneCopy.format(this.t().documents.writer.position, { line, column });
  });

  /** Which side scrolled last, while the other follows it: its own scroll event is not sent back. */
  private scrollLead: 'text' | 'preview' | null = null;

  constructor() {
    effect(onCleanup => {
      const text = this.text();
      if (this.shown() === 'write') return;
      if (untracked(this.previewText) === null) {
        this.previewText.set(text);
        return;
      }
      onCleanup(this.frames.next(() => {
        this.previewText.set(text);
      }));
    });
    afterNextRender(() => {
      const caret = this.caret();
      if (!caret) return;
      const field = this.field().nativeElement;
      field.setSelectionRange(caret.start, caret.end);
      this.at.set(caret);
      // Opened again in a new place (the panel, or wide): focus stays with the text, or with the way back.
      if (this.shown() !== 'preview') field.focus({ preventScroll: false });
      else this.host.nativeElement.querySelector<HTMLElement>('[data-documents-widen]')?.focus();
    });
  }

  /** Puts the person in the text (after opening a document, or leaving the preview). */
  focus(): void {
    if (this.shown() === 'preview') return;
    this.field().nativeElement.focus({ preventScroll: true });
  }

  protected format(template: string, params: Record<string, string | number>): string {
    return this.paneCopy.format(template, params);
  }

  protected label(tool: FormatTool): string {
    return (this.t().documents.writer as Record<MdCommand, string>)[tool.command];
  }

  protected title(tool: FormatTool): string {
    const label = this.label(tool);
    return tool.key
      ? this.paneCopy.format(this.t().documents.writer.shortcut, { label, keys: `${this.mod}${tool.key}` })
      : label;
  }

  protected onInput(event: Event): void {
    this.edited.emit((event.target as HTMLTextAreaElement).value);
    this.trackCaret();
  }

  protected trackCaret(): void {
    const field = this.field().nativeElement;
    const caret = { start: field.selectionStart, end: field.selectionEnd };
    const at = this.at();
    if (caret.start === at.start && caret.end === at.end) return;
    this.at.set(caret);
    this.caretChange.emit(caret);
  }

  protected setMode(mode: WriterMode): void {
    this.mode.set(mode);
    if (mode !== 'preview') afterNextRender(() => { this.focus(); }, { injector: this.injector });
  }

  protected run(command: MdCommand): void {
    const field = this.field().nativeElement;
    const edit = mdCommand(field.value, field.selectionStart, field.selectionEnd, command, {
      column: this.t().documents.writer.column,
    });
    this.apply(edit);
  }

  /**
   * Arrow keys, Home and End move along the toolbar (a toolbar is one tab stop). A click never takes focus from the text:
   * the command edits it where the caret is.
   */
  protected onToolKeydown(event: KeyboardEvent): void {
    const button = event.currentTarget as HTMLButtonElement;
    const bar = button.closest('[role="toolbar"]');
    if (!bar) return;
    const buttons = [...bar.querySelectorAll<HTMLButtonElement>('[data-format]')];
    const at = buttons.indexOf(button);
    const rtl = getComputedStyle(bar).direction === 'rtl';
    const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[event.key];
    let next: number | undefined;
    if (step !== undefined) next = (at + step + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = buttons.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    const target = buttons[next];
    this.toolStop.set(target.dataset['format'] as MdCommand);
    target.focus();
  }

  /** Save from anywhere in the writer, with the keys every editor uses. */
  protected onHostKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      this.saveRequested.emit();
    }
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (!this.markdown() || event.isComposing) return;
    const field = this.field().nativeElement;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && !event.shiftKey) {
      const command = SHORTCUTS[event.key.toLowerCase()];
      if (command) {
        event.preventDefault();
        this.run(command);
      }
      return;
    }
    let edit: TextEdit | undefined;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      edit = continueBlock(field.value, field.selectionStart, field.selectionEnd);
    } else if (event.key === 'Tab' && !event.altKey && !mod) {
      edit = indentList(field.value, field.selectionStart, field.selectionEnd, event.shiftKey);
    }
    if (edit) {
      event.preventDefault();
      this.apply(edit);
    }
  }

  /**
   * Makes the edit as typing would, so the browser's Undo takes it back; where the browser can't, the text is set
   * directly. Either way the editor hears it as input.
   */
  private apply(edit: TextEdit): void {
    const field = this.field().nativeElement;
    field.focus({ preventScroll: true });
    if (!edit.insert && edit.from === edit.to) {
      field.setSelectionRange(edit.selStart, edit.selEnd);
      return;
    }
    field.setSelectionRange(edit.from, edit.to);
    const before = field.value;
    let typed = false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to edit a field that Undo keeps
      typed = edit.insert ? document.execCommand('insertText', false, edit.insert) : document.execCommand('delete');
    } catch {
      typed = false;
    }
    if (!typed || field.value === before) {
      field.setRangeText(edit.insert, edit.from, edit.to, 'end');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    field.setSelectionRange(edit.selStart, edit.selEnd);
    this.trackCaret();
  }

  /** Split view: the text and its preview scroll together, each to the same share of its length. */
  protected follow(from: 'text' | 'preview'): void {
    if (this.shown() !== 'split') return;
    if (this.scrollLead && this.scrollLead !== from) return;
    const field = this.field().nativeElement, preview = this.previewEl()?.nativeElement;
    if (!preview) return;
    const [source, target] = from === 'text' ? [field, preview] : [preview, field];
    const range = source.scrollHeight - source.clientHeight;
    const share = range > 0 ? source.scrollTop / range : 0;
    this.scrollLead = from;
    target.scrollTop = share * (target.scrollHeight - target.clientHeight);
    this.frames.next(() => {
      this.scrollLead = null;
    });
  }
}
