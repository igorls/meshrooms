import { Component, ElementRef, afterNextRender, computed, inject, output, signal, viewChild } from '@angular/core';
import { normalizeTopicTag } from '@domain/browser/work-topics';
import { Copy } from '../../../platform/i18n/copy';
import { Icon } from '../../../ui/icon/icon';
import { topicLabel } from './topic-path';
import { Tooltip } from '../../../ui/tooltip/tooltip';

/**
 * Naming a new topic, in the rail or, on a phone, in the topic bar above the conversation: a hash, the name as it is
 * typed, and beneath it what the name will become.
 */
@Component({
  selector: 'mr-topic-add',
  imports: [Icon, Tooltip],
  templateUrl: './topic-add.html',
  styleUrl: './topic-add.css',
})
export class TopicAdd {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  /** A valid topic path, already normalized. */
  readonly added = output<string>();
  /** Closed without adding; `refocus` when it was a key press, so focus goes back to the button. */
  readonly closed = output<{ readonly refocus: boolean }>();

  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  protected readonly draft = signal('');
  protected readonly normalized = computed(() => normalizeTopicTag(this.draft()));
  protected readonly invalid = computed(() => this.draft().trim().length > 0 && !this.normalized());
  protected readonly hint = computed(() => {
    const t = this.text().topics;
    const next = this.normalized();
    if (next) return this.copy.format(t.addPreview, { topic: topicLabel(next) });
    return this.invalid() ? t.addInvalid : '';
  });

  constructor() {
    afterNextRender(() => this.field()?.nativeElement.focus());
  }

  protected onInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
  }

  protected submit(event: Event): void {
    event.preventDefault();
    const next = this.normalized();
    if (next) this.added.emit(next);
  }

  /** Leaving an empty field closes it, without pulling focus back from wherever it went. */
  protected onBlur(): void {
    if (!this.draft().trim()) this.closed.emit({ refocus: false });
  }
}
