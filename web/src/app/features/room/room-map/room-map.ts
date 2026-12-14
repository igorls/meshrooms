import { createDataWorker } from '../../../data-plane/worker-host';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  type WritableSignal,
  viewChild,
} from '@angular/core';
import { parseMarkdown } from '@domain/markdown';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { LayoutState } from '../../../platform/layout-state';
import { Markdown } from '../../../ui/markdown/markdown';
import type { RoomMapEntry } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { TimelineStore } from '../../../state/room/timeline-store';
import { Icon } from '../../../ui/icon/icon';
import {
  queryHistory,
  type HistoryQuery,
  type HistoryRequest,
  type HistoryResult,
  chapterCopy,
  contextFor,
  daysFor,
  dayStart,
  type MapFilter,
  type MapPlace,
} from './room-map.model';

@Component({
  imports: [Icon, Markdown, AgentMark],
  selector: 'mr-room-map',
  styleUrl: './room-map.css',
  templateUrl: './room-map.html',
})
export class RoomMap {
  readonly roomId = input.required<string>();
  readonly place = input.required<WritableSignal<MapPlace>>();
  readonly closed = output();
  readonly jump = output<RoomMapEntry>();
  readonly latest = output();

  private readonly timeline = inject(TimelineStore);
  private readonly copy = inject(Copy);
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  protected readonly fmt = inject(Formatters).current;
  private readonly roomText = this.copy.select('room');
  protected readonly t = computed(() => this.roomText().map);
  protected readonly filters: readonly MapFilter[] = [
    'all',
    'mentions',
    'decisions',
    'files',
    'saved',
  ];
  private readonly mapView = viewChild.required<ElementRef<HTMLElement>>('mapView');
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');
  private readonly revision = signal(0);
  protected readonly busy = signal(false);
  protected readonly failed = signal(false);
  protected readonly limit = signal(25);
  protected readonly prefs = computed(() => this.place()());
  private readonly snapshot = computed(() => {
    this.revision();
    return this.timeline.mapSnapshot(this.roomId());
  });
  protected readonly more = computed(() => this.snapshot().more);
  private readonly rows = computed(() =>
    this.snapshot()
      .entries.filter((m) => Number.isFinite(dayStart(m.at)))
      .sort((a, b) => a.at - b.at),
  );
  protected readonly newest = computed(() => this.rows().at(-1)?.at ?? Date.now());
  protected readonly first = computed(() => this.rows()[0]?.at ?? this.newest());
  protected readonly total = computed(() =>
    this.copy.format(this.t().summary, { n: this.fmt().number.format(this.rows().length) }),
  );
  private readonly layout = inject(LayoutState);
  protected readonly span = computed(() => (this.layout.viewportCompact() ? 7 : 14));
  protected readonly wholeHistory = computed(
    () =>
      this.prefs().day === null &&
      this.prefs().offset === 0 &&
      (!!this.prefs().query.trim() || this.prefs().filter !== 'all'),
  );
  private readonly request = computed(() => {
    const { day, filter, query, offset, pins } = this.prefs();
    const options: HistoryQuery = {
      day, filter, query, offset, pins, span: this.span(), newest: this.newest(),
      whole: this.wholeHistory(), limit: this.limit(),
    };
    return { rows: this.rows(), options };
  }, { equal: (a, b) => a.rows === b.rows && a.options.pins === b.options.pins &&
    a.options.query === b.options.query && a.options.day === b.options.day &&
    a.options.offset === b.options.offset && a.options.filter === b.options.filter &&
    a.options.limit === b.options.limit && a.options.span === b.options.span });
  private readonly result = signal<HistoryResult['page'] | null>(null);
  private readonly fallback = signal(false);
  private readonly useWorker = computed(() => !this.fallback() && this.rows().length >= 1000);
  protected readonly page = computed(() => {
    const { rows, options } = this.request();
    return this.useWorker() ? this.result() : queryHistory(rows, options);
  });
  protected readonly days = computed(() =>
    (this.page()?.days ?? daysFor([], this.newest(), this.prefs().offset, this.span())).map((d) => ({
      ...d,
      number: new Date(d.at).getDate(),
      label: this.fmt().day.format(d.at) + ' · ' + this.fmt().number.format(d.count),
    })),
  );
  protected readonly summary = computed(() => {
    const n = this.fmt().number.format(this.page()?.count ?? 0);
    return this.copy.format(this.wholeHistory() ? this.t().historyMatches : this.t().periodCount, {
      n,
    });
  });
  protected readonly visible = computed(() => {
    let lastDay: number | undefined;
    return (this.page()?.groups ?? [])
      .map((group) => {
        const day = dayStart(group.first);
        const date = day !== lastDay ? this.fmt().day.format(day) : null;
        lastDay = day;
        const lead = group.entry;
        const authors = [
          lead,
          ...group.authors.filter(
            (m) => (m.authorId ?? m.author) !== (lead.authorId ?? lead.author),
          ),
        ];
        return {
          ...group,
          ...chapterCopy(group),
          date,
          authors: authors
            .slice(0, 3)
            .map((a) => ({ name: a.author, mark: agentMarkFor(a.harness), harness: a.harness })),
          extra: Math.max(0, authors.length - 3),
          start: this.fmt().time.format(group.first),
          end: this.fmt().time.format(group.last),
        };
      });
  });
  protected readonly context = computed(() => {
    const range = contextFor(this.rows(), this.prefs().selected);
    return (
      range && {
        ...range,
        rows: range.rows.map((row) => ({
          ...row,
          mark: agentMarkFor(row.harness),
          blocks: parseMarkdown(row.text),
        })),
      }
    );
  });
  protected readonly resume = computed(() =>
    this.rows().find((m) => m.key === this.prefs().resume),
  );
  private scrollTop = 0;
  private returnKey: string | null = null;

  protected escape(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    if (this.context()) this.view(null);
    else if (this.prefs().query) this.choose({ query: '' });
    else this.closed.emit();
  }

  constructor() {
    // One dedicated worker per open map. A new query reuses its history, and a
    // stale reply can never replace results for a different query or room.
    let worker: Worker | undefined;
    let sent: readonly RoomMapEntry[] | undefined;
    let version = 0;
    const stop = () => {
      version++;
      worker?.terminate();
      worker = undefined;
      sent = undefined;
    };
    const failed = () => { stop(); this.fallback.set(true); };
    this.destroy.onDestroy(stop);
    effect(() => {
      if (!this.useWorker()) { stop(); return; }
      const { rows, options } = this.request();
      this.result.set(null);
      try {
        if (!worker) {
          worker = createDataWorker();
          worker.onmessage = ({ data }: MessageEvent<HistoryResult>) => {
            if (data.id === version) this.result.set(data.page);
          };
          worker.onerror = failed;
          worker.onmessageerror = failed;
        }
        const request: HistoryRequest = {
          type: 'history', id: ++version, query: options, ...(sent !== rows ? { rows } : {}),
        };
        worker.postMessage(request);
        sent = rows;
      } catch { failed(); }
    });
    effect((onCleanup) => {
      const stop = this.timeline.watchMap(this.roomId(), () => {
        this.revision.update((n) => n + 1);
      });
      onCleanup(stop);
    });
    afterNextRender(() => {
      this.mapView().nativeElement.focus({ preventScroll: true });
      this.center();
    });
  }

  protected update(patch: Partial<MapPlace>): void {
    const next = { ...this.prefs(), ...patch };
    this.place().set(next);
  }

  protected choose(patch: Partial<MapPlace>): void {
    if (patch.query !== undefined || patch.filter !== undefined)
      patch = { ...patch, offset: 0, day: null };
    this.update(patch);
    this.limit.set(25);
    this.list()?.nativeElement.scrollTo(0, 0);
  }

  protected pin(key: string): void {
    const pins = new Set(this.prefs().pins);
    if (!pins.delete(key)) pins.add(key);
    this.update({ pins });
  }

  protected count(n: number): string {
    return this.copy.format(this.t().count, { n: this.fmt().number.format(n) });
  }

  protected view(key: string | null): void {
    if (!this.context()) {
      this.scrollTop = this.list()?.nativeElement.scrollTop ?? 0;
      this.returnKey = key;
    }
    this.update({ selected: key, ...(key ? { resume: key } : {}) });
    afterNextRender(
      () => {
        this.center();
      },
      { injector: this.injector },
    );
  }

  private center(): void {
    const list = this.list()?.nativeElement;
    if (!list) return;
    if (this.context()) {
      const current = list.querySelector<HTMLElement>('article.selected');
      current?.focus({ preventScroll: true });
      current?.scrollIntoView({ block: 'center' });
    } else {
      list.scrollTo(0, this.scrollTop);
      if (this.returnKey) {
        const target = Array.from(list.querySelectorAll<HTMLElement>('.story')).find(
          (btn) => btn.dataset['key'] === this.returnKey,
        );
        (target ?? this.mapView().nativeElement).focus({ preventScroll: true });
      }
    }
  }

  protected async load(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.failed.set(false);
    try {
      // Page only on demand. Five local pages advance up to 1,000 messages per click.
      const id = this.roomId();
      for (let page = 0; page < 5 && this.more(); page++) {
        const size = this.rows().length;
        await this.timeline.loadMapPage(id);
        if (this.destroy.destroyed || id !== this.roomId()) return;
        this.revision.update((n) => n + 1);
        if (this.rows().length <= size) break;
      }
    } catch {
      if (!this.destroy.destroyed) this.failed.set(true);
    } finally {
      if (!this.destroy.destroyed) this.busy.set(false);
    }
  }
}
