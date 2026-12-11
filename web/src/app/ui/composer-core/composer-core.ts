import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LayoutState } from '../../platform/layout-state';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import { IdFactory } from '../id-factory';
import { MentionAutocomplete } from '../mention-autocomplete/mention-autocomplete';
import {
  buildMentionOptions,
  type MentionOption,
  type MentionOptionLabels,
  type MentionParticipant,
} from '../mention-autocomplete/mention-autocomplete.model';
import { MentionList } from '../mention-autocomplete/mention-list';
import { TaskMentionAutocomplete } from '../task-mention/task-mention-autocomplete';
import {
  buildTaskMentionOptions,
  type TaskMentionItem,
  type TaskMentionOption,
  type TaskStatusLabels,
} from '../task-mention/task-mention.model';
import { TaskMentionList } from '../task-mention/task-mention-list';
import { Tooltip } from '../tooltip/tooltip';

@Component({
  selector: 'mr-composer-core',
  imports: [Button, Icon, MentionAutocomplete, MentionList, TaskMentionAutocomplete, TaskMentionList, Tooltip],
  templateUrl: './composer-core.html',
  styleUrl: './composer-core.css',
  host: {
    class: 'mr-composer-core',
    '[class.is-dragover]': 'dragOver()',
    '(dragover)': 'onDragOver($event)',
    '(dragleave)': 'onDragLeave($event)',
    '(drop)': 'onDrop($event)',
  },
})
export class ComposerCore {
  private readonly doc = inject(DOCUMENT);
  private readonly layout = inject(LayoutState);
  private readonly ids = inject(IdFactory);
  private readonly destroyRef = inject(DestroyRef);

  readonly text = model.required<string>();
  readonly participants = input<readonly MentionParticipant[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly mentionOptions = input<readonly MentionOption[] | null>(null);
  readonly mentionLabels = input<MentionOptionLabels | undefined>(undefined);
  readonly mentionListLabel = input<string>('Mention someone');
  readonly tasks = input<readonly TaskMentionItem[]>([]);
  readonly taskStatusLabels = input<TaskStatusLabels | undefined>(undefined);
  readonly taskListLabel = input<string>('Mention a task');
  readonly inputLabel = input<string>('Message');
  readonly placeholder = input<string>('');
  readonly sendLabel = input.required<string>();
  readonly sendAriaLabel = input<string | null>(null);
  readonly maxLength = input<number>(4000);
  readonly rows = input<number>(2);
  readonly disabled = input<boolean>(false);
  /** The draft stays readable but takes no more typing (another tab holds the room, say). */
  readonly readonly = input<boolean>(false);
  readonly busy = input<boolean>(false);
  readonly canSend = input<boolean | null>(null);
  readonly coarsePointer = input<boolean | null>(null);

  readonly send = output();
  readonly filesChosen = output<File[]>();
  readonly escapePressed = output();
  readonly mentionChosen = output<MentionOption>();
  readonly taskMentionChosen = output<TaskMentionOption>();

  protected readonly inputId = this.ids.next('mr-composer-input');
  protected readonly listId = this.ids.next('mr-mention-list');
  protected readonly taskListId = this.ids.next('mr-task-mention-list');

  private readonly textareaEl = viewChild.required<ElementRef<HTMLTextAreaElement>>('textareaEl');
  protected readonly mention = viewChild.required(MentionAutocomplete);
  protected readonly taskMention = viewChild.required(TaskMentionAutocomplete);

  private readonly resizeTick = signal(0);
  protected readonly dragOver = signal(false);

  protected readonly effectiveOptions = computed<readonly MentionOption[]>(() => {
    const explicit = this.mentionOptions();
    if (explicit !== null) return explicit;
    return buildMentionOptions(this.participants(), this.viewerId(), this.mentionLabels());
  });

  protected readonly effectiveTaskOptions = computed<readonly TaskMentionOption[]>(() =>
    buildTaskMentionOptions(this.tasks(), this.taskStatusLabels())
  );

  protected readonly effectiveCanSend = computed(() => {
    if (this.disabled() || this.busy()) return false;
    const explicit = this.canSend();
    return explicit !== null ? explicit : this.text().trim().length > 0;
  });

  protected readonly isCoarse = computed(() => this.coarsePointer() ?? this.layout.coarse());
  // A draft in the box: on a phone the text keeps the whole width and the tools sit under it (composer-core.css).
  protected readonly isFilled = computed(() => this.text().length > 0);

  // When the browser supports CSS `field-sizing: content` (Chromium/Safari), sizing is handled natively in CSS with
  // zero forced synchronous layouts per keystroke. Only unsupported engines fall back to JS measurement.
  private readonly supportsFieldSizing =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

  constructor() {
    if (!this.supportsFieldSizing) {
      const win = this.doc.defaultView;
      if (win) {
        const bump = () => {
          this.resizeTick.update(n => n + 1);
        };
        win.addEventListener('resize', bump);
        win.visualViewport?.addEventListener('resize', bump);
        this.destroyRef.onDestroy(() => {
          win.removeEventListener('resize', bump);
          win.visualViewport?.removeEventListener('resize', bump);
        });
      }

      // Auto-grow fallback via afterRenderEffect({ mixedReadWrite }), holding parent minBlockSize while measuring.
      afterRenderEffect({
        mixedReadWrite: () => {
          this.syncTextareaHeight();
        },
      });
    }
  }

  private syncTextareaHeight(): void {
    void this.text();
    void this.resizeTick();
    const el = this.textareaEl().nativeElement;
    const parent = el.parentElement;
    if (!parent) return;
    const heldHeight = parent.offsetHeight;
    parent.style.minBlockSize = `${String(heldHeight)}px`;
    el.style.blockSize = 'auto';
    const nextHeight = el.scrollHeight + el.offsetHeight - el.clientHeight;
    const win = this.doc.defaultView;
    const maxBlockSize = win ? Number.parseFloat(win.getComputedStyle(el).maxBlockSize) : Number.NaN;
    // The scrollbar shows only once the text outgrows the box's cap, never for a sub-pixel of rounding at one line.
    const exceedsCap = Number.isFinite(maxBlockSize) && nextHeight > maxBlockSize + 1;
    el.style.blockSize = `${String(nextHeight)}px`;
    el.style.overflowY = exceedsCap ? 'auto' : 'hidden';
    parent.style.minBlockSize = '';
  }

  focus(): void {
    this.textareaEl().nativeElement.focus();
  }

  startMention(): void {
    this.mention().start();
  }

  protected onInput(event: Event): void {
    const el = event.target as HTMLTextAreaElement;
    this.text.set(el.value);
  }

  protected onKeyDown(event: KeyboardEvent): void {
    if (this.mention().handleKeyDown(event)) {
      return;
    }
    if (this.taskMention().handleKeyDown(event)) {
      return;
    }
    if (event.key === 'Escape') {
      this.escapePressed.emit();
      return;
    }
    const ime229 = Reflect.get(event, 'keyCode') === 229;
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing &&
      !ime229 &&
      !this.isCoarse()
    ) {
      event.preventDefault();
      this.submit();
    }
  }

  protected onPaste(event: ClipboardEvent): void {
    const files = event.clipboardData?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      this.filesChosen.emit(Array.from(files));
    }
  }

  protected onDragOver(event: DragEvent): void {
    if (this.disabled()) return;
    const types = event.dataTransfer?.types;
    if (types && Array.from(types).includes('Files')) {
      event.preventDefault();
      this.dragOver.set(true);
    }
  }

  protected onDragLeave(event: DragEvent): void {
    const host = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (!host || !related || !host.contains(related)) {
      this.dragOver.set(false);
    }
  }

  protected onDrop(event: DragEvent): void {
    this.dragOver.set(false);
    if (this.disabled()) return;
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      this.filesChosen.emit(Array.from(files));
    }
  }

  protected onSubmit(event: SubmitEvent): void {
    event.preventDefault();
    this.submit();
  }

  protected submit(): void {
    if (!this.effectiveCanSend()) return;
    this.send.emit();
  }
}
