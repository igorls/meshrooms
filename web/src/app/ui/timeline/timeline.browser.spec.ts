import { Component, Injector, Signal, WritableSignal, inject, input, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { Timeline } from './timeline';
import { TimelineRowTemplate } from './timeline-row-template';
import { TimelineHarness } from './timeline.harness';
import { TimelineSnapshots } from './timeline-snapshots';

interface TestRow {
  readonly key: string;
  readonly text: string;
  readonly estimate: number;
  readonly receipt?: string;
  readonly reactions?: boolean;
}

const renderCounts = new Map<string, number>();

function nextFrame(): Promise<void> {
  return new Promise<void>(resolve => {
    document.defaultView?.requestAnimationFrame(() => {
      resolve();
    });
  });
}

async function settleLayout(durationMs = 80): Promise<void> {
  await new Promise<void>(resolve => {
    const anim = document.body.animate([], { duration: durationMs });
    anim.onfinish = () => {
      resolve();
    };
  });
}

@Component({
  selector: 'mr-test-counted-row',
  template: `
    <article class="test-row">
      <button type="button" class="test-row__btn">{{ row().text }}</button>
      @if (row().receipt) {
        <span class="test-row__receipt">{{ row().receipt }}</span>
      }
      @if (row().reactions) {
        <div class="test-row__reactions">👍 1</div>
      }
      <span class="test-row__probe">{{ countRender() }}</span>
    </article>
  `,
  styles: '.test-row__reactions { block-size: 34px; }',
})
class TestCountedRow {
  readonly rowSignal = input.required<Signal<TestRow>>();
  protected row(): TestRow {
    return this.rowSignal()();
  }
  protected countRender(): string {
    const r = this.row();
    renderCounts.set(r.key, (renderCounts.get(r.key) ?? 0) + 1);
    return '';
  }
}

@Component({
  imports: [Timeline, TimelineRowTemplate, TestCountedRow],
  template: `
    <div class="host-box">
      <mr-timeline
        [rows]="rowKeys()"
        [keyOf]="keyOf"
        [estimateOf]="estimateOf"
        label="Conversation"
        [snapshotKey]="snapshotKey()"
        [atLiveEnd]="atLiveEnd()"
        [loading]="loading()"
        (nearTop)="nearTopHits.set(nearTopHits() + 1)"
      >
        <ng-template mrTimelineRow let-key>
          <mr-test-counted-row [rowSignal]="signalFor(key)" />
        </ng-template>
      </mr-timeline>
    </div>
  `,
  styles: '.host-box { inline-size: 420px; block-size: 360px; display: flex; }',
})
class TimelineHost {
  readonly injector = inject(Injector);
  readonly snapshotKey = signal('room-a');
  readonly atLiveEnd = signal(true);
  readonly loading = signal(false);
  readonly nearTopHits = signal(0);

  readonly rowMap = new Map<string, WritableSignal<TestRow>>();
  readonly rowKeys = signal<string[]>([]);

  readonly keyOf = (k: string) => k;
  readonly estimateOf = (k: string) => this.rowMap.get(k)?.().estimate ?? 56;

  seed(count: number, prefix = 'msg'): void {
    this.rowMap.clear();
    const keys: string[] = [];
    for (let i = 0; i < count; i++) {
      const key = `${prefix}-${String(i)}`;
      keys.push(key);
      this.rowMap.set(
        key,
        signal<TestRow>({
          key,
          text: `Row ${String(i)}: message content line`,
          estimate: 48 + (i % 3) * 16,
        })
      );
    }
    this.rowKeys.set(keys);
  }

  signalFor(key: string): Signal<TestRow> {
    return this.rowMap.get(key)!;
  }

  patchRow(key: string, patch: Partial<TestRow>): void {
    const s = this.rowMap.get(key);
    if (s) {
      s.update(prev => ({ ...prev, ...patch }));
    }
  }

  appendRow(key: string, text: string): void {
    this.rowMap.set(key, signal<TestRow>({ key, text, estimate: 56 }));
    this.rowKeys.update(list => [...list, key]);
  }

  prependRows(count: number, prefix = 'old'): void {
    const added: string[] = [];
    for (let i = 0; i < count; i++) {
      const key = `${prefix}-${String(i)}`;
      added.push(key);
      this.rowMap.set(key, signal<TestRow>({ key, text: `Older row ${String(i)}`, estimate: 56 }));
    }
    this.rowKeys.update(list => [...added, ...list]);
  }
}

describe('mr-timeline (M2 virtualized transcript)', () => {
  beforeEach(() => {
    renderCounts.clear();
  });

  it('sets role="log" aria-live="off", anchors to end, and shows Skeleton while loading', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    fixture.componentInstance.loading.set(true);
    await fixture.whenStable();

    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(TimelineHarness);
    const scroller = await harness.getScroller();
    expect(await scroller.getAttribute('role')).toBe('log');
    expect(await scroller.getAttribute('aria-live')).toBe('off');
    expect(await scroller.getAttribute('aria-label')).toBe('Conversation');
    expect(await harness.isBusy()).toBe(true);
    expect(fixture.nativeElement.querySelector('mr-skeleton')).toBeTruthy();

    fixture.componentInstance.loading.set(false);
    fixture.componentInstance.seed(80);
    await fixture.whenStable();
    await settleLayout();

    expect(await harness.isBusy()).toBe(false);
    const mounted = await harness.getMountedRowKeys();
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted).toContain('msg-79');
  });

  it('patches a single row signal without re-rendering any other mounted row', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    fixture.componentInstance.seed(60);
    await fixture.whenStable();
    await settleLayout();

    const mountedKeys = Array.from(
      fixture.nativeElement.querySelectorAll('.mr-timeline__item') as NodeListOf<HTMLElement>
    ).map(el => el.dataset['key']!);
    expect(mountedKeys.length).toBeGreaterThan(4);

    const before = new Map<string, number>();
    for (const k of mountedKeys) {
      before.set(k, renderCounts.get(k) ?? 0);
    }

    const targetKey = mountedKeys[mountedKeys.length - 1]!;
    fixture.componentInstance.patchRow(targetKey, { receipt: 'Stored on 1 of 1' });
    await fixture.whenStable();

    const targetEl = fixture.nativeElement.querySelector(`[data-key="${targetKey}"]`) as HTMLElement;
    expect(targetEl.querySelector('.test-row__receipt')?.textContent).toBe('Stored on 1 of 1');

    let changedRows = 0;
    for (const k of mountedKeys) {
      const delta = (renderCounts.get(k) ?? 0) - (before.get(k) ?? 0);
      if (delta > 0) changedRows++;
    }
    expect(changedRows).toBe(1);
    expect((renderCounts.get(targetKey) ?? 0) - (before.get(targetKey) ?? 0)).toBe(1);
  });

  it('reports leaving and reaching the bottom within the same tall final message', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    fixture.componentInstance.seed(1);
    fixture.componentInstance.patchRow('msg-0', { text: 'Long message '.repeat(450) });
    await fixture.whenStable();
    await settleLayout();
    const timeline = fixture.debugElement.children[0].children[0].componentInstance as Timeline<string>;
    const scroller = fixture.nativeElement.querySelector('.mr-timeline__scroller') as HTMLElement;
    const bottom = scroller.scrollHeight - scroller.clientHeight;
    expect(bottom).toBeGreaterThan(240);
    const positions: boolean[] = [];
    timeline.visibleRange.subscribe(() => positions.push(timeline.isAtEnd()));
    for (const offset of [180, 140, 0]) {
      scroller.scrollTop = bottom - offset;
      await settleLayout();
    }
    expect(positions).toEqual([false, true]);
  });

  it('is where the reader left it after a panel covered it (not drawn for a while)', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    fixture.componentInstance.seed(60);
    await fixture.whenStable();
    await settleLayout();
    const box = fixture.nativeElement.querySelector('.host-box') as HTMLElement;
    const scroller = fixture.nativeElement.querySelector('.mr-timeline__scroller') as HTMLElement;
    const cover = async (): Promise<void> => {
      box.style.display = 'none';
      await settleLayout(150);
      box.style.display = '';
      await settleLayout(150);
    };
    const fromEnd = (): number => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;

    await cover();
    expect(fromEnd()).toBeLessThan(2);

    scroller.scrollTop = Math.round(scroller.scrollHeight / 2);
    await settleLayout(150);
    const middle = scroller.scrollTop;
    await cover();
    expect(Math.abs(scroller.scrollTop - middle)).toBeLessThan(2);
  });

  it('follows appends only when atLiveEnd is true and preserves anchor on prepend', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    fixture.componentInstance.seed(120);
    await fixture.whenStable();
    await settleLayout();

    const timeline = fixture.debugElement.children[0].children[0].componentInstance as Timeline<string>;
    timeline.scrollToEnd('auto');
    await fixture.whenStable();
    await settleLayout();

    // Append while atLiveEnd = true
    fixture.componentInstance.appendRow('msg-live', 'New live message');
    await fixture.whenStable();
    await settleLayout(450);
    expect(fixture.nativeElement.querySelector('[data-key="msg-live"]')).toBeTruthy();

    // Scroll to middle and prepend older rows -> anchor drift < 3px
    timeline.jumpTo('msg-50', 'start');
    await fixture.whenStable();
    await settleLayout();
    fixture.componentInstance.atLiveEnd.set(false);
    await fixture.whenStable();

    const scroller = fixture.nativeElement.querySelector('section[role="log"]') as HTMLElement;
    const anchorBefore =
      (
        fixture.nativeElement.querySelector('[data-key="msg-50"]') as HTMLElement
      ).getBoundingClientRect().top - scroller.getBoundingClientRect().top;

    fixture.componentInstance.prependRows(30);
    await fixture.whenStable();
    await settleLayout();

    const anchorAfter =
      (
        fixture.nativeElement.querySelector('[data-key="msg-50"]') as HTMLElement
      ).getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThan(3);

    // Detached append does not jump to end
    const scrollTopBefore = scroller.scrollTop;
    fixture.componentInstance.appendRow('msg-detached', 'Arrived while detached');
    await fixture.whenStable();
    await settleLayout();
    expect(Math.abs(scroller.scrollTop - scrollTopBefore)).toBeLessThan(3);
  });

  it('opening a long room lands at the end without asking for older history, also when coming back to it', async () => {
    // Each room switch mounts a fresh timeline, whose virtualizer starts at the top before it is placed at the end.
    for (const visit of ['first open', 'coming back']) {
      const fixture = TestBed.createComponent(TimelineHost);
      const host = fixture.componentInstance;
      host.seed(300, 'a');
      await fixture.whenStable();
      await settleLayout(300);
      const scroller = fixture.nativeElement.querySelector('section[role="log"]') as HTMLElement;

      // Being placed at the end is not reaching the top: that request would trim the newest rows from the window.
      expect(host.nearTopHits(), visit).toBe(0);
      expect(scroller.scrollTop + scroller.clientHeight, visit).toBeGreaterThan(scroller.scrollHeight - 4);

      if (visit === 'coming back') {
        // Scrolling to the top still asks for older history.
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event('scroll'));
        await fixture.whenStable();
        await settleLayout();
        expect(host.nearTopHits()).toBeGreaterThan(0);
      }
      fixture.destroy();
    }
  });

  it('jumps to a row that arrives with the next window, as a jump outside the window loads one around it', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    const host = fixture.componentInstance;
    host.seed(300, 'a');
    await fixture.whenStable();
    await settleLayout(300);
    const timeline = fixture.debugElement.children[0].children[0].componentInstance as Timeline<string>;

    // The window around the target replaces the rows; the jump is asked for before they render.
    host.seed(300, 'b');
    timeline.jumpTo('b-5', 'center');
    await fixture.whenStable();
    await settleLayout(300);

    const scroller = fixture.nativeElement.querySelector('section[role="log"]') as HTMLElement;
    const row = fixture.nativeElement.querySelector('[data-key="b-5"]') as HTMLElement | null;
    expect(row).toBeTruthy();
    const box = row!.getBoundingClientRect(), view = scroller.getBoundingClientRect();
    expect(box.bottom).toBeGreaterThan(view.top);
    expect(box.top).toBeLessThan(view.bottom);
  });

  it('keeps the row the reader is on in place while the width changes frame by frame (a side panel sliding open)', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    const host = fixture.componentInstance;
    host.seed(150);
    // Long enough to wrap, so every row's height depends on the width.
    for (const key of host.rowKeys()) {
      host.patchRow(key, { text: `${key}: ${'a message long enough to wrap onto more lines as the view narrows '.repeat(3)}` });
    }
    await fixture.whenStable();
    await settleLayout();

    const timeline = fixture.debugElement.children[0].children[0].componentInstance as Timeline<string>;
    // Rows drawn once, then grown after they were measured (an image loading in, a message unfolding): the heights
    // kept for this width are the ones from before, and a width never seen yet starts from those.
    timeline.jumpTo('msg-60', 'start');
    await fixture.whenStable();
    await settleLayout();
    for (let i = 55; i < 80; i++) {
      host.patchRow(`msg-${String(i)}`, { text: `msg-${String(i)}: ${'a much longer message that has grown since it was first drawn '.repeat(8)}` });
    }
    await fixture.whenStable();
    await settleLayout();
    timeline.jumpTo('msg-90', 'start');
    await fixture.whenStable();
    await settleLayout();
    host.atLiveEnd.set(false);
    await fixture.whenStable();
    await settleLayout();

    const box = fixture.nativeElement.querySelector('.host-box') as HTMLElement;
    const scroller = fixture.nativeElement.querySelector('section[role="log"]') as HTMLElement;
    const rows = [...scroller.querySelectorAll<HTMLElement>('[data-key]')];
    const top = scroller.getBoundingClientRect().top;
    const anchor = rows.find(r => r.getBoundingClientRect().top >= top) ?? rows[0];
    const key = anchor.dataset['key'] ?? '';
    const offsetOf = () => {
      const el = scroller.querySelector<HTMLElement>(`[data-key="${key}"]`);
      return el ? el.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null;
    };
    const before = offsetOf();
    expect(before).not.toBeNull();

    // Narrower each frame, across several width buckets none of which has been measured yet.
    for (const width of [400, 370, 340, 310, 280, 260]) {
      box.style.inlineSize = `${String(width)}px`;
      // Checked on the very next frames, the ones the reader sees while the width moves.
      await nextFrame();
      await nextFrame();
      const now = offsetOf();
      expect(now, `at ${String(width)}px`).not.toBeNull();
      expect(Math.abs((now ?? 0) - (before ?? 0)), `at ${String(width)}px`).toBeLessThan(3);
    }
    await fixture.whenStable();
    await settleLayout(600);
    expect(Math.abs((offsetOf() ?? 0) - (before ?? 0))).toBeLessThan(3);
  });

  it('pins focused row via rangeExtractor and records 40px width-bucket measurements', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    fixture.componentInstance.seed(150);
    await fixture.whenStable();
    await settleLayout();

    const timeline = fixture.debugElement.children[0].children[0].componentInstance as Timeline<string>;
    timeline.jumpTo('msg-5', 'start');
    await fixture.whenStable();
    await settleLayout();

    const rowBtn = fixture.nativeElement.querySelector(
      '[data-key="msg-5"] .test-row__btn'
    ) as HTMLButtonElement;
    expect(rowBtn).toBeTruthy();
    rowBtn.focus();
    await fixture.whenStable();

    // Scroll all the way to the end; focused row msg-5 must stay mounted!
    timeline.scrollToEnd('auto');
    await fixture.whenStable();
    await settleLayout();
    expect(fixture.nativeElement.querySelector('[data-key="msg-5"]')).toBeTruthy();

    // Width bucket recorded in TimelineSnapshots
    const snapshots = TestBed.inject(TimelineSnapshots);
    const measured =
      snapshots.size('room-a', 400, 'msg-149') ??
      snapshots.size('room-a', 440, 'msg-149') ??
      snapshots.size('room-a', 360, 'msg-149');
    expect(measured).toBeGreaterThan(0);
  });

  it('repositions subsequent rows without overlap or gap when a mounted row grows (e.g. reaction chip appears)', async () => {
    const fixture = TestBed.createComponent(TimelineHost);
    const host = fixture.componentInstance;
    host.seed(30);
    await fixture.whenStable();
    await settleLayout();

    // Case A: row grows while rows below are already mounted (without calling fixture.whenStable)
    host.patchRow('msg-27', { reactions: true });
    await settleLayout(200);

    const scroller = fixture.nativeElement.querySelector('section[role="log"]') as HTMLElement;
    const neonA = scroller.querySelector<HTMLElement>('[data-key="msg-27"]')!;
    const igorA = scroller.querySelector<HTMLElement>('[data-key="msg-28"]')!;
    const thirdA = scroller.querySelector<HTMLElement>('[data-key="msg-29"]')!;
    expect(Math.abs(igorA.getBoundingClientRect().top - neonA.getBoundingClientRect().bottom), 'Case A: igor below neon').toBeLessThan(2);
    expect(Math.abs(thirdA.getBoundingClientRect().top - igorA.getBoundingClientRect().bottom), 'Case A: third below igor').toBeLessThan(2);

    // Case B: row grows AND a new row is appended below (without calling fixture.whenStable)
    host.patchRow('msg-28', { reactions: true });
    host.appendRow('msg-30', 'Third appended');
    await settleLayout(450);

    const neonB = scroller.querySelector<HTMLElement>('[data-key="msg-28"]')!;
    const igorB = scroller.querySelector<HTMLElement>('[data-key="msg-29"]')!;
    const thirdB = scroller.querySelector<HTMLElement>('[data-key="msg-30"]')!;
    expect(Math.abs(igorB.getBoundingClientRect().top - neonB.getBoundingClientRect().bottom), 'Case B: igor below neon').toBeLessThan(2);
    expect(Math.abs(thirdB.getBoundingClientRect().top - igorB.getBoundingClientRect().bottom), 'Case B: third below igor').toBeLessThan(2);

    // Case C: append triggers smooth scroll, then row above grows mid-scroll
    host.appendRow('msg-31', 'Mid-scroll append');
    await nextFrame();
    host.patchRow('msg-29', { reactions: true });
    await settleLayout(450);

    const neonC = scroller.querySelector<HTMLElement>('[data-key="msg-29"]')!;
    const igorC = scroller.querySelector<HTMLElement>('[data-key="msg-30"]')!;
    const thirdC = scroller.querySelector<HTMLElement>('[data-key="msg-31"]')!;
    expect(Math.abs(igorC.getBoundingClientRect().top - neonC.getBoundingClientRect().bottom), 'Case C: igor below neon').toBeLessThan(2);
    expect(Math.abs(thirdC.getBoundingClientRect().top - igorC.getBoundingClientRect().bottom), 'Case C: third below igor').toBeLessThan(2);

    // Case D: pure DOM growth inside a mounted row (no signal change on host)
    const extra = document.createElement('div');
    extra.style.blockSize = '34px';
    igorC.appendChild(extra);
    await settleLayout(200);
    expect(Math.abs(thirdC.getBoundingClientRect().top - igorC.getBoundingClientRect().bottom), 'Case D: third below grown igor').toBeLessThan(2);
  });
});
