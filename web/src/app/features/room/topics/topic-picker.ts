import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  model,
  signal,
  viewChild,
} from '@angular/core';
import { normalizeTopicTag } from '@domain/browser/work-topics';
import { Copy } from '../../../platform/i18n/copy';
import { TopicStore } from '../../../state/room/topic-store';
import { Icon } from '../../../ui/icon/icon';
import { Popover } from '../../../ui/popover/popover';
import { topicLabel, topicSegments } from './topic-path';
import { Tooltip } from '../../../ui/tooltip/tooltip';

interface PickerOption {
  readonly id: string;
  readonly kind: 'none' | 'topic' | 'create';
  readonly path: string | null;
  readonly segments: readonly string[];
  readonly depth: number;
  readonly label: string;
}

let nextId = 0;

/**
 * Where what you send goes: a button that names the topic, opening a list of the room's topics to find one in, or to
 * name a new one. Arrow keys move, Enter picks, Escape closes.
 */
@Component({
  selector: 'mr-topic-picker',
  imports: [CdkOverlayOrigin, Popover, Icon, Tooltip],
  templateUrl: './topic-picker.html',
  styleUrl: './topic-picker.css',
})
export class TopicPicker {
  private readonly copy = inject(Copy);
  private readonly injector = inject(Injector);
  private readonly store = inject(TopicStore);
  protected readonly text = this.copy.select('room');

  readonly value = model<string | null>(null);
  readonly disabled = input(false);
  /** `chip` sits in the composer's tools; `field` fills a row, as in a task's facts. */
  readonly appearance = input<'chip' | 'field'>('chip');
  readonly ariaLabelPrefix = input<string | null>(null);

  private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
  private readonly search = viewChild<ElementRef<HTMLInputElement>>('search');

  protected readonly uid = `mr-topic-picker-${String(nextId++)}`;
  protected readonly open = signal(false);
  protected readonly query = signal('');
  protected readonly activeIndex = signal(0);

  /** The topic without its hash, which the button draws as an icon. */
  protected readonly display = computed(() => {
    const v = this.value();
    return v ? topicSegments(v).join(' › ') : this.text().topics.picker;
  });
  protected readonly triggerLabel = computed(() => {
    const v = this.value();
    return this.copy.format(this.text().topics.pickerAria, {
      topic: v ? topicLabel(v) : this.text().topics.pickerNone,
    });
  });

  private readonly created = computed(() => normalizeTopicTag(this.query()));
  protected readonly invalid = computed(() => this.query().trim().length > 0 && !this.created());

  protected readonly options = computed<readonly PickerOption[]>(() => {
    const t = this.text().topics;
    const q = this.query().trim().toLowerCase().replace(/^#+/, '');
    const flat = this.store.flat();
    // Typed as a name ("Room UI", "a / b") or as a path: an existing topic is found either way.
    const typed = q.replace(/\s*›\s*/g, '/'), named = this.created();
    const out: PickerOption[] = [];
    if (!q) out.push({ id: `${this.uid}-none`, kind: 'none', path: null, segments: [], depth: 1, label: t.pickerNone });
    for (const node of flat) {
      if (q && !node.path.includes(typed) && !(named && node.path.includes(named))) continue;
      out.push({
        id: `${this.uid}-${node.path.replace(/\//g, '--')}`,
        kind: 'topic',
        path: node.path,
        segments: topicSegments(node.path),
        depth: q ? 1 : node.depth,
        label: topicLabel(node.path),
      });
    }
    const created = this.created();
    if (created && !flat.some(n => n.path === created)) {
      out.push({
        id: `${this.uid}-create`,
        kind: 'create',
        path: created,
        segments: topicSegments(created),
        depth: 1,
        label: this.copy.format(t.pickerCreate, { topic: topicLabel(created) }),
      });
    }
    return out;
  });

  protected readonly hint = computed(() => {
    const t = this.text().topics;
    if (this.invalid()) return t.pickerInvalid;
    if (!this.query().trim() && this.store.flat().length === 0) return t.pickerEmpty;
    return null;
  });

  protected readonly activeId = computed(() => this.options()[this.activeIndex()]?.id ?? null);

  protected toggle(): void {
    if (this.open()) this.close();
    else this.show();
  }

  private show(): void {
    this.query.set('');
    const current = this.value();
    const index = this.options().findIndex(o => o.path === current);
    this.activeIndex.set(Math.max(0, index));
    this.open.set(true);
  }

  protected onAttach(): void {
    afterNextRender(() => this.search()?.nativeElement.focus(), { injector: this.injector });
  }

  protected onQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const count = this.options().length;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (count > 0) this.activeIndex.update(i => (i + 1) % count);
        return;
      case 'ArrowUp':
        event.preventDefault();
        if (count > 0) this.activeIndex.update(i => (i - 1 + count) % count);
        return;
      case 'Home':
        event.preventDefault();
        this.activeIndex.set(0);
        return;
      case 'End':
        event.preventDefault();
        this.activeIndex.set(Math.max(0, count - 1));
        return;
      case 'Enter': {
        event.preventDefault();
        const option = this.options().at(this.activeIndex());
        if (option) this.pick(option);
        return;
      }
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        this.close();
        return;
    }
  }

  protected pick(option: PickerOption): void {
    if (option.kind === 'create' && option.path) this.store.addDraftTopic(option.path);
    this.value.set(option.path);
    this.close();
  }

  protected close(): void {
    if (!this.open()) return;
    this.open.set(false);
    this.trigger()?.nativeElement.focus({ preventScroll: true });
  }
}
