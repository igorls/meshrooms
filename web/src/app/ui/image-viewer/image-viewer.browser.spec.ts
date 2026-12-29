import { Component, inject, signal, type Signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { page } from 'vitest/browser';
import { DialogService, type DialogRef } from '../dialog/dialog';
import { DialogHarness } from '../dialog/dialog.harness';
import {
  ImageViewerDialog,
  type ImageViewerData,
  type ImageViewerItem,
  type ImageViewerResult,
  type ImageViewerSet,
} from './image-viewer';
import { ImageViewerHarness } from './image-viewer.harness';

const LABELS = {
  reply: 'Reply',
  showInChat: 'Show in chat',
  download: 'Download',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  fit: 'Whole image',
  closeUp: 'Look closer',
  images: 'Images',
  earlier: 'Previous message with images',
  later: 'Next message with images',
  broken: 'This image can’t be shown here.',
};

const svgUrl = (width: number, height: number) => {
  const [w, h] = [String(width), String(height)];
  return (
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#3f8f6f"/></svg>`)
  );
};

/** An image named after its key, of its message `m-KEY` unless told otherwise. */
const image = (key: string, width = 2400, height = 1600, more: Partial<ImageViewerItem> = {}): ImageViewerItem => ({
  key,
  url: `${svgUrl(width, height)}#${key}`,
  name: `${key}.png`,
  size: 1_000,
  width,
  height,
  messageId: `m-${key}`,
  ...more,
});

@Component({ template: `<button type="button" class="opener">Open image</button>` })
class ViewerTriggerHost {
  readonly dialogs = inject(DialogService);

  open(data: ImageViewerData): DialogRef<ImageViewerResult> {
    return this.dialogs.open<ImageViewerDialog, ImageViewerData, ImageViewerResult>(ImageViewerDialog, {
      data,
      size: 'viewer',
      presentation: 'dialog',
      labelledBy: 'mr-image-viewer-title',
    });
  }
}

const one = (selector: string) => document.querySelector<HTMLElement>(selector);
const must = (selector: string): HTMLElement => {
  const el = one(selector);
  if (!el) throw new Error(`${selector} is not there`);
  return el;
};
const title = () => one('#mr-image-viewer-title')?.textContent.trim();
const count = () => one('.mr-image-viewer__count')?.textContent.trim();
const shown = () => must('.mr-image-viewer__img.is-current') as HTMLImageElement;
const zoomed = () => must('.mr-image-viewer__stage').classList.contains('is-zoomed');
const disabled = (selector: string) => must(selector).getAttribute('aria-disabled') === 'true';

let clock = 0;
/** A pointer event at a time of its own, so a slow drag and a flick are told apart whatever the machine's speed. */
function pointer(type: string, x: number, y: number, more: PointerEventInit & { after?: number } = {}): void {
  const { after = 16, ...init } = more;
  clock += after;
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'touch', ...init });
  Object.defineProperty(event, 'timeStamp', { value: clock });
  must('.mr-image-viewer__stage').dispatchEvent(event);
}

/** One finger from here to there in five moves, resting before it lifts unless it is thrown. */
function swipe(from: [number, number], to: [number, number], { thrown = false, touch = true } = {}): void {
  const pointerType = touch ? 'touch' : 'mouse';
  pointer('pointerdown', ...from, { pointerType });
  for (let i = 1; i <= 5; i++) {
    pointer('pointermove', from[0] + ((to[0] - from[0]) * i) / 5, from[1] + ((to[1] - from[1]) * i) / 5, { pointerType });
  }
  pointer('pointerup', ...to, { pointerType, after: thrown ? 8 : 200 });
}

function press(x: number, y: number, pointerType = 'mouse'): void {
  pointer('pointerdown', x, y, { pointerType });
  pointer('pointerup', x, y, { pointerType });
  must('.mr-image-viewer__stage').dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
}

function middle(): [number, number] {
  const box = shown().getBoundingClientRect();
  return [box.left + box.width / 2, box.top + box.height / 2];
}

describe('ImageViewerDialog (mr-image-viewer via DialogService)', () => {
  let fixture: ComponentFixture<ViewerTriggerHost>;
  let refs: DialogRef<ImageViewerResult>[];

  beforeEach(async () => {
    refs = [];
    await page.viewport(1280, 800);
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            actions: { close: 'Close', cancel: 'Cancel', confirm: 'Confirm' },
            imageViewer: { previous: 'Previous image', next: 'Next image', position: '{n} of {total}' },
          }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);
    fixture = TestBed.createComponent(ViewerTriggerHost);
    await fixture.whenStable();
    must('.opener').focus();
  });

  afterEach(async () => {
    for (const ref of refs) {
      ref.close();
      await fixture.whenStable();
      await ref.afterClosed();
    }
    document.documentElement.removeAttribute('data-theme');
    await page.viewport(414, 896);
  });

  async function openSets(
    sets: Signal<readonly ImageViewerSet[]>,
    set: string,
    item: string,
    more: Partial<ImageViewerData> = {}
  ): Promise<DialogRef<ImageViewerResult>> {
    const ref = fixture.componentInstance.open({ sets, start: { set, item }, labels: LABELS, ...more });
    refs.push(ref);
    await settle();
    // Drawn, and arrived.
    await expect.poll(() => one('.mr-image-viewer__img.is-current.is-shown:not(.is-growing)')).toBeTruthy();
    return ref;
  }

  const open = (items: readonly ImageViewerItem[], item = items[0].key, more: Partial<ImageViewerData> = {}) =>
    openSets(signal([{ key: 'set', items }]), 'set', item, more);

  async function settle(): Promise<void> {
    await fixture.whenStable();
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        resolve();
      };
      ch.port2.postMessage(null);
    });
    await fixture.whenStable();
  }

  async function key(name: string): Promise<void> {
    must('mr-image-viewer').dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    await settle();
  }

  async function click(selector: string): Promise<void> {
    must(selector).click();
    await settle();
  }

  it('fills the window in both themes, starts on Close, and gives the focus back when it leaves', async () => {
    const ref = await open([image('diagram', 2400, 1600, { author: 'Igor' })]);
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    const dialog = await rootLoader.getHarness(DialogHarness);
    expect(await dialog.isModal()).toBe(true);
    expect(await dialog.getClasses()).toContain('mr-dialog--viewer');
    const viewer = await rootLoader.getHarness(ImageViewerHarness);
    expect(await viewer.getTitle()).toBe('diagram.png');
    expect(must('.mr-image-viewer__meta').textContent).toMatch(/^Igor · 2400×1600 · /);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Close');

    for (const theme of ['light', 'dark']) {
      document.documentElement.setAttribute('data-theme', theme);
      const box = must('mr-image-viewer').getBoundingClientRect();
      expect([box.left, box.top, box.width, box.height].map(Math.round)).toEqual([0, 0, 1280, 800]);
    }

    await viewer.close();
    await ref.afterClosed();
    expect(one('dialog[mrDialog]')).toBeNull();
    expect(document.activeElement).toBe(one('.opener'));
  });

  it('shows every image whole, tall, wide or tiny, on a desktop or a phone and after the window changes', async () => {
    const whole = () => {
      const s = must('.mr-image-viewer__stage').getBoundingClientRect();
      const i = shown().getBoundingClientRect();
      return i.width > 0 && i.height > 0 && i.top >= s.top - 1 && i.bottom <= s.bottom + 1 && i.left >= s.left - 1 && i.right <= s.right + 1;
    };
    for (const [width, height] of [[1280, 800], [1280, 520], [390, 844]] as const) {
      await page.viewport(width, height);
      for (const [w, h] of [[900, 4000], [780, 11004], [4000, 300], [16, 16]] as const) {
        const ref = await open([image('image', w, h)]);
        await expect.poll(whole, { message: `${String(w)}x${String(h)} at ${String(width)}x${String(height)}` }).toBe(true);
        if (w === 16) expect(Math.round(shown().getBoundingClientRect().width)).toBe(16);
        ref.close();
        await settle();
        await ref.afterClosed();
      }
    }
    await page.viewport(1280, 800);
    await open([image('tall', 900, 4000)]);
    await page.viewport(1000, 480);
    await expect.poll(() => whole() && Math.round(must('.mr-image-viewer__stage').getBoundingClientRect().height)).toBe(480);
  });

  it('zooms at the very point clicked, moves with a drag or the arrow keys, and a second click shows it whole', async () => {
    await open([image('a'), image('b')]);
    const before = shown().getBoundingClientRect();
    const [x, y] = [before.left + before.width * 0.3, before.top + before.height * 0.4];
    press(x, y);
    await expect.poll(() => Math.round(shown().getBoundingClientRect().width)).toBe(2400);
    const after = shown().getBoundingClientRect();
    expect((x - after.left) / after.width).toBeCloseTo(0.3, 2);
    expect((y - after.top) / after.height).toBeCloseTo(0.4, 2);
    expect(zoomed()).toBe(true);

    swipe([600, 400], [500, 350], { touch: false });
    await expect.poll(() => Math.round(shown().getBoundingClientRect().left - after.left)).toBe(-100);
    await key('ArrowRight');
    expect(title()).toBe('a.png');
    await expect.poll(() => Math.round(shown().getBoundingClientRect().left - after.left)).toBe(-190);

    press(600, 400);
    await expect.poll(() => Math.round(shown().getBoundingClientRect().width)).toBe(Math.round(before.width));
    expect(zoomed()).toBe(false);
  });

  it('opens a long page at the width it reads at, from its top when a button asks', async () => {
    await open([image('log', 900, 5200)]);
    expect(shown().getBoundingClientRect().height).toBeLessThan(800);
    await click('.mr-image-viewer__percent');
    await expect.poll(() => Math.round(shown().getBoundingClientRect().width)).toBe(900);
    const top = shown().getBoundingClientRect().top;
    expect(top).toBeGreaterThan(0);
    expect(top).toBeLessThan(100);
  });

  it('zooms in steps from the keyboard and the buttons, to four times at most, and with Ctrl and the wheel', async () => {
    await open([image('a')]);
    expect(disabled('.mr-image-viewer__zoom-out')).toBe(true);
    for (let i = 0; i < 12; i++) await key('+');
    expect(must('.mr-image-viewer__percent').textContent.trim()).toBe('400%');
    expect(disabled('.mr-image-viewer__zoom-in')).toBe(true);
    await key('0');
    expect(zoomed()).toBe(false);
    await click('.mr-image-viewer__zoom-in');
    expect(zoomed()).toBe(true);
    await key('0');
    const wheel = new WheelEvent('wheel', { deltaY: -200, ctrlKey: true, clientX: 640, clientY: 400, bubbles: true, cancelable: true });
    must('.mr-image-viewer__stage').dispatchEvent(wheel);
    await settle();
    expect(wheel.defaultPrevented).toBe(true);
    expect(zoomed()).toBe(true);
  });

  it("steps through a message's images and stops at both ends", async () => {
    await open([image('first'), image('second', 900, 4000), image('third')], 'second');
    expect([title(), count()]).toEqual(['second.png', '2 of 3']);
    await click('.mr-image-viewer__step--next');
    expect([title(), count(), shown().alt]).toEqual(['third.png', '3 of 3', 'third.png']);
    expect(must('.mr-image-viewer__download').getAttribute('download')).toBe('third.png');
    expect(disabled('.mr-image-viewer__step--next')).toBe(true);
    await click('.mr-image-viewer__step--next');
    await key('ArrowRight');
    expect(title()).toBe('third.png');
    for (let i = 0; i < 4; i++) await key('ArrowLeft');
    expect(title()).toBe('first.png');
    expect(disabled('.mr-image-viewer__step--prev')).toBe(true);
    must('.mr-image-viewer__thumb[aria-label="third.png"]').click();
    await settle();
    expect(title()).toBe('third.png');
    expect(must('[aria-live="polite"].sr-only').textContent).toContain('third.png');
  });

  it('goes up to the message before and down to the one after, and nowhere past them', async () => {
    const sets = signal<readonly ImageViewerSet[]>([
      { key: 'm1', items: [image('old')] },
      { key: 'm2', items: [image('a'), image('b')] },
      { key: 'm3', items: [image('new')] },
    ]);
    await openSets(sets, 'm2', 'b');
    expect(count()).toBe('2 of 2');
    await key('ArrowUp');
    expect(title()).toBe('old.png');
    expect(one('.mr-image-viewer__step')).toBeNull();
    expect(disabled('.mr-image-viewer__earlier')).toBe(true);
    await key('ArrowUp');
    expect(title()).toBe('old.png');
    await click('.mr-image-viewer__later');
    expect(title()).toBe('a.png');
    await key('ArrowDown');
    await key('ArrowDown');
    expect(title()).toBe('new.png');
    expect(disabled('.mr-image-viewer__later')).toBe(true);
  });

  it('has nothing to step with for a single image', async () => {
    await open([image('only')]);
    for (const part of ['step', 'count', 'strip', 'messages']) expect(one(`.mr-image-viewer__${part}`)).toBeNull();
  });

  it('follows the room: an image that leaves is not stepped to, the one shown gives way, and the last one closes it', async () => {
    const [a, b, c] = [image('a', 300, 200), image('b', 301, 200), image('c', 302, 200)];
    const sets = signal<readonly ImageViewerSet[]>([{ key: 'room', items: [a, b, c] }]);
    const show = async (...items: ImageViewerItem[]) => {
      sets.set(items.length > 0 ? [{ key: 'room', items }] : []);
      await settle();
    };
    const ref = await openSets(sets, 'room', 'b');

    await show(a, b);
    expect([title(), count()]).toEqual(['b.png', '2 of 2']);
    // A newer image arrives before it: the same one stays, one place on.
    await show(image('d'), a, b, c);
    expect([title(), count()]).toEqual(['b.png', '3 of 4']);

    // The image shown is retracted: its neighbour takes its place, and its pixels are gone.
    await show(a, c);
    expect(title()).toBe('c.png');
    expect(one(`img[src="${b.url}"]`)).toBeNull();
    expect(must('.mr-image-viewer__download').getAttribute('href')).toBe(c.url);

    await show();
    expect(await ref.afterClosed()).toBeUndefined();
    expect(one('mr-image-viewer')).toBeNull();
  });

  it('answers or goes to the message of the image shown, and offers neither where it cannot', async () => {
    let ref = await open([image('a'), image('b')]);
    await key('ArrowRight');
    await click('.mr-image-viewer__show');
    expect(await ref.afterClosed()).toEqual({ action: 'show', messageId: 'm-b' });

    ref = await open([image('a')]);
    await click('.mr-image-viewer__reply');
    expect(await ref.afterClosed()).toEqual({ action: 'reply', messageId: 'm-a' });

    ref = await open([image('a')], 'a', { canReply: signal(false) });
    expect(one('.mr-image-viewer__reply')).toBeNull();
    expect(one('.mr-image-viewer__show')).toBeTruthy();
    ref.close();
    await ref.afterClosed();

    await open([image('loose', 300, 200, { messageId: undefined })]);
    expect(one('.mr-image-viewer__reply')).toBeNull();
    expect(one('.mr-image-viewer__show')).toBeNull();
  });

  it('closes on a click beside the image, and not at the end of a drag', async () => {
    const ref = await open([image('small', 200, 200)]);
    swipe([20, 300], [60, 340], { touch: false });
    must('.mr-image-viewer__stage').dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 60, clientY: 340 }));
    await settle();
    expect(must('mr-image-viewer').classList.contains('is-closing')).toBe(false);
    press(20, 300);
    await settle();
    expect(await ref.afterClosed()).toBeUndefined();
  });

  it('says so when an image cannot be drawn, and still offers the download', async () => {
    const bad = image('bad', 300, 200, { url: 'data:image/png;base64,AAAA' });
    refs.push(
      fixture.componentInstance.open({
        sets: signal([{ key: 'set', items: [bad, image('b')] }]),
        start: { set: 'set', item: 'bad' },
        labels: LABELS,
      })
    );
    await expect.poll(() => one('.mr-image-viewer__broken')?.textContent.trim()).toBe(LABELS.broken);
    expect(must('.mr-image-viewer__download').getAttribute('download')).toBe('bad.png');
    expect(one('.mr-image-viewer__zoom')).toBeNull();
    // Its thumbnail is a sign for a picture, not the browser's torn one.
    expect(one('.mr-image-viewer__thumb[aria-current] img')).toBeNull();
  });

  describe('with a finger', () => {
    beforeEach(async () => {
      await page.viewport(390, 844);
    });

    it('swipes to the next image, settles back from a short one, and gives a little at the end', async () => {
      await open([image('a'), image('b')]);
      swipe([200, 400], [170, 400]);
      await expect.poll(() => must('.mr-image-viewer__track').style.transform).toBe('');
      expect(title()).toBe('a.png');
      swipe([300, 400], [120, 410]);
      await expect.poll(title).toBe('b.png');
      swipe([300, 400], [60, 400]);
      await settle();
      expect(title()).toBe('b.png');
      swipe([200, 400], [240, 400], { thrown: true });
      await expect.poll(title).toBe('a.png');
    });

    it('is pulled down to close, and stays when pulled a little', async () => {
      const ref = await open([image('a')]);
      swipe([200, 400], [205, 450]);
      await settle();
      expect(must('mr-image-viewer').classList.contains('is-closing')).toBe(false);
      swipe([200, 400], [210, 560]);
      await settle();
      expect(await ref.afterClosed()).toBeUndefined();
    });

    it('zooms with two fingers around the point between them, and with two taps', async () => {
      await open([image('a')]);
      const width = shown().getBoundingClientRect().width;
      pointer('pointerdown', 150, 422);
      pointer('pointerdown', 250, 422, { pointerId: 2 });
      pointer('pointermove', 100, 422);
      pointer('pointermove', 300, 422, { pointerId: 2 });
      await settle();
      expect(shown().getBoundingClientRect().width).toBeCloseTo(width * 2, 0);
      pointer('pointerup', 300, 422, { pointerId: 2 });
      pointer('pointerup', 100, 422);
      await settle();
      expect(zoomed()).toBe(true);
      for (let i = 0; i < 2; i++) press(...middle(), 'touch');
      await settle();
      expect(zoomed()).toBe(false);
    });

    it('clears the screen with one tap and brings the controls back with another, or with the keyboard', async () => {
      await open([image('a')]);
      const bare = () => must('mr-image-viewer').classList.contains('is-bare');
      press(195, 422, 'touch');
      await expect.poll(bare).toBe(true);
      press(195, 422, 'touch');
      await expect.poll(bare).toBe(false);
      press(195, 422, 'touch');
      await expect.poll(bare).toBe(true);
      must('.mr-image-viewer__close').blur();
      must('.mr-image-viewer__close').focus();
      await expect.poll(bare).toBe(false);
    });

    it('keeps the browser from making a fling of it, which would take the next tap on the page', async () => {
      await open([image('a')]);
      const move = new TouchEvent('touchmove', { bubbles: true, cancelable: true });
      must('.mr-image-viewer__stage').dispatchEvent(move);
      expect(move.defaultPrevented).toBe(true);
    });
  });

  it('grows out of its thumbnail, hides that meanwhile, and goes back into it', async () => {
    const thumb = document.createElement('img');
    thumb.src = svgUrl(2400, 1600);
    thumb.style.cssText = 'position:fixed;left:40px;top:60px;width:120px;height:90px;object-fit:cover';
    document.body.append(thumb);
    try {
      const ref = fixture.componentInstance.open({
        sets: signal([{ key: 'set', items: [image('a')] }]),
        start: { set: 'set', item: 'a' },
        labels: LABELS,
        thumb: () => thumb,
      });
      refs.push(ref);
      await expect.poll(() => one('.mr-image-viewer__img.is-growing')).toBeTruthy();
      expect(thumb.style.visibility).toBe('hidden');
      await expect.poll(() => one('.mr-image-viewer__img.is-growing')).toBeNull();
      expect(thumb.style.visibility).toBe('');
      ref.close();
      await settle();
      expect(one('.mr-image-viewer__img.is-shrinking')).toBeTruthy();
      await ref.afterClosed();
      expect(thumb.style.visibility).toBe('');
    } finally {
      thumb.remove();
    }
  });
});
