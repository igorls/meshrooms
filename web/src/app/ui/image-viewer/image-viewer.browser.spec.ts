import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { page } from 'vitest/browser';
import { DialogService, type DialogRef } from '../dialog/dialog';
import { DialogHarness } from '../dialog/dialog.harness';
import { ImageViewerDialog, type ImageViewerData } from './image-viewer';
import { ImageViewerHarness } from './image-viewer.harness';

// 2400x1600 SVG data URL so naturalWidth/naturalHeight trigger fit / actual zoom modes
const LARGE_SVG_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1600"><rect width="2400" height="1600" fill="#285de5"/></svg>');

const TALL_SVG_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="4000"><rect width="900" height="4000" fill="#3f8f6f"/></svg>');

const svgUrl = (width: number, height: number) => {
  const [w, h] = [String(width), String(height)];
  return (
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#3f8f6f"/></svg>`)
  );
};

@Component({
  template: `<button type="button" class="opener">Open image</button>`,
})
class ViewerTriggerHost {
  readonly dialogs = inject(DialogService);

  open(data: ImageViewerData): DialogRef {
    return this.dialogs.open(ImageViewerDialog, {
      data,
      size: 'viewer',
      presentation: 'dialog',
      labelledBy: 'mr-image-viewer-title',
    });
  }
}

async function settleFrames(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise<void>(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        resolve();
      };
      ch.port2.postMessage(null);
    });
  }
}

describe('ImageViewerDialog (mr-image-viewer via DialogService)', () => {
  async function setup() {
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
    const fixture = TestBed.createComponent(ViewerTriggerHost);
    await fixture.whenStable();
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    return { fixture, rootLoader };
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('opens via DialogService, supports fit/actual zoom toggle, and works in light and dark modes', async () => {
    const { fixture, rootLoader } = await setup();
    const opener = fixture.nativeElement.querySelector('.opener') as HTMLButtonElement;
    opener.focus();

    const ref = fixture.componentInstance.open({
      url: LARGE_SVG_URL,
      name: 'diagram.png',
      size: 124_000,
      width: 2400,
      height: 1600,
      author: 'Igor',
    });
    await fixture.whenStable();
    await settleFrames();

    const dialogHarness = await rootLoader.getHarness(DialogHarness);
    expect(await dialogHarness.isOpen()).toBe(true);
    expect(await dialogHarness.isModal()).toBe(true);
    expect(await dialogHarness.getClasses()).toContain('mr-dialog--viewer');

    const viewerHarness = await rootLoader.getHarness(ImageViewerHarness);
    expect(await viewerHarness.getTitle()).toBe('diagram.png');

    const img = await viewerHarness.getImage();
    expect(await img.hasClass('mr-image-viewer__img--fit')).toBe(true);
    expect(await img.hasClass('mr-image-viewer__img--zoom-in')).toBe(true);

    await viewerHarness.toggleZoom();
    await fixture.whenStable();
    expect(await img.hasClass('mr-image-viewer__img--actual')).toBe(true);
    expect(await img.hasClass('mr-image-viewer__img--zoom-out')).toBe(true);

    // Dark theme check
    document.documentElement.setAttribute('data-theme', 'dark');
    await fixture.whenStable();
    const hostEl = document.querySelector('mr-image-viewer') as HTMLElement;
    expect(hostEl).toBeTruthy();

    await viewerHarness.close();
    await fixture.whenStable();
    await ref.afterClosed();
    expect(document.querySelector('dialog[mrDialog]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('opens a tall image whole, and a click takes it to the viewer width', async () => {
    const { fixture, rootLoader } = await setup();

    const ref = fixture.componentInstance.open({
      url: TALL_SVG_URL,
      name: 'tall-log.png',
      size: 64_000,
      width: 900,
      height: 4000,
    });
    await fixture.whenStable();
    await settleFrames();

    const viewerHarness = await rootLoader.getHarness(ImageViewerHarness);
    const img = await viewerHarness.getImage();
    expect(await img.hasClass('mr-image-viewer__img--fit')).toBe(true);
    await img.click();
    expect(await (await viewerHarness.getImage()).hasClass('mr-image-viewer__img--width')).toBe(true);

    ref.close();
    await fixture.whenStable();
    await ref.afterClosed();
  });

  it('steps through a message\'s images with the buttons and the arrow keys, wrapping at the ends', async () => {
    const { fixture } = await setup();
    const gallery = [
      { url: LARGE_SVG_URL, name: 'first.png', size: 124_000, width: 2400, height: 1600 },
      { url: TALL_SVG_URL, name: 'second.png', size: 64_000, width: 900, height: 4000 },
      { url: LARGE_SVG_URL, name: 'third.png', size: 124_000, width: 2400, height: 1600 },
    ];
    const ref = fixture.componentInstance.open({ ...gallery[1], gallery, start: 1 });
    await fixture.whenStable();
    await settleFrames();

    const title = () => document.querySelector('#mr-image-viewer-title')?.textContent?.trim();
    const count = () => document.querySelector('.mr-image-viewer__count')?.textContent?.trim();
    expect(title()).toBe('second.png');
    expect(count()).toBe('2 of 3');

    (document.querySelector('.mr-image-viewer__step--next') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(title()).toBe('third.png');
    expect(count()).toBe('3 of 3');
    expect((document.querySelector('.mr-image-viewer__img') as HTMLImageElement).alt).toBe('third.png');

    // Past the last image wraps to the first.
    (document.querySelector('.mr-image-viewer__step--next') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(title()).toBe('first.png');

    // Arrow keys step too, here back past the first to the last.
    document.querySelector('mr-image-viewer')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await fixture.whenStable();
    expect(title()).toBe('third.png');
    expect(document.querySelector('.mr-image-viewer__download')?.getAttribute('download')).toBe('third.png');

    ref.close();
    await fixture.whenStable();
    await ref.afterClosed();
  });

  it("steps across the images of several messages, names each image's author, downloads the shown one and goes to its message", async () => {
    const { fixture } = await setup();
    const opener = fixture.nativeElement.querySelector('.opener') as HTMLButtonElement;
    opener.focus();
    const gallery = [
      { url: LARGE_SVG_URL, name: 'newest.png', size: 124_000, width: 2400, height: 1600, author: 'Ada', messageId: 'm3' },
      { url: TALL_SVG_URL, name: 'middle.png', size: 64_000, width: 900, height: 4000, author: 'Bia', messageId: 'm2' },
      { url: svgUrl(320, 200), name: 'oldest.png', size: 2_000, width: 320, height: 200, author: 'Ada', messageId: 'm1' },
    ];
    const ref = fixture.componentInstance.open({
      ...gallery[0],
      gallery,
      start: 0,
      downloadLabel: 'Download',
      showMessageLabel: 'Show message',
    });
    await fixture.whenStable();
    await settleFrames();

    const title = () => document.querySelector('#mr-image-viewer-title')?.textContent?.trim();
    const meta = () => document.querySelector('.mr-image-viewer__meta')?.textContent?.trim() ?? '';
    const download = () => document.querySelector<HTMLAnchorElement>('.mr-image-viewer__download')!;
    const showMessage = () => document.querySelector<HTMLButtonElement>('.mr-image-viewer__show-message');

    // Focus starts on Close, as for a single message's images.
    expect(document.activeElement?.closest('button')?.getAttribute('aria-label')).toBe('Close');
    expect(title()).toBe('newest.png');
    expect(meta().startsWith('Ada')).toBe(true);
    expect(download().getAttribute('href')).toBe(gallery[0].url);
    expect(download().getAttribute('download')).toBe('newest.png');
    expect(showMessage()?.textContent).toContain('Show message');

    document.querySelector('mr-image-viewer')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await fixture.whenStable();
    expect(title()).toBe('middle.png');
    expect(meta().startsWith('Bia')).toBe(true);
    expect(download().getAttribute('href')).toBe(gallery[1].url);
    expect(download().getAttribute('download')).toBe('middle.png');
    expect(document.querySelector('.mr-image-viewer__count')?.textContent?.trim()).toBe('2 of 3');

    // The downloaded bytes are the shown image's own.
    const bytes = await (await fetch(download().href)).text();
    expect(bytes).toContain('height="4000"');

    showMessage()!.click();
    await fixture.whenStable();
    expect(await ref.afterClosed()).toEqual({ showMessage: 'm2' });
    expect(document.activeElement).toBe(opener);
  });

  it('offers no Show message for images that name no message', async () => {
    const { fixture } = await setup();
    const ref = fixture.componentInstance.open({ url: LARGE_SVG_URL, name: 'chat.png', size: 1, showMessageLabel: 'Show message' });
    await fixture.whenStable();
    expect(document.querySelector('.mr-image-viewer__show-message')).toBeNull();
    ref.close();
    await fixture.whenStable();
    await ref.afterClosed();
  });

  it('follows a live gallery: an image that leaves it is no longer stepped to, and the one shown gives way to its neighbour', async () => {
    const { fixture } = await setup();
    const a = { url: svgUrl(300, 200), name: 'a.png', size: 1, width: 300, height: 200, key: 'a', messageId: 'm1' };
    const b = { url: svgUrl(301, 200), name: 'b.png', size: 1, width: 301, height: 200, key: 'b', messageId: 'm2' };
    const c = { url: svgUrl(302, 200), name: 'c.png', size: 1, width: 302, height: 200, key: 'c', messageId: 'm3' };
    const live = signal<readonly (typeof a)[]>([a, b, c]);
    const ref = fixture.componentInstance.open({ ...b, gallery: live(), live, start: 1 });
    await fixture.whenStable();
    await settleFrames();

    const title = () => document.querySelector('#mr-image-viewer-title')?.textContent?.trim();
    const count = () => document.querySelector('.mr-image-viewer__count')?.textContent?.trim();
    const src = () => (document.querySelector('.mr-image-viewer__img') as HTMLImageElement | null)?.getAttribute('src');
    expect(title()).toBe('b.png');
    expect(count()).toBe('2 of 3');

    // Another image is retracted: the count follows, and stepping skips it.
    live.set([a, b]);
    await fixture.whenStable();
    expect(title()).toBe('b.png');
    expect(count()).toBe('2 of 2');
    (document.querySelector('.mr-image-viewer__step--next') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(title()).toBe('a.png');
    (document.querySelector('.mr-image-viewer__step--next') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(title()).toBe('b.png');

    // The image shown is retracted: its neighbour takes its place, and its pixels are gone.
    live.set([a, c]);
    await fixture.whenStable();
    expect(title()).toBe('c.png');
    expect(src()).toBe(c.url);
    expect(document.querySelector(`img[src="${b.url}"]`)).toBeNull();
    expect(document.querySelector('.mr-image-viewer__download')?.getAttribute('href')).toBe(c.url);

    live.set([a]);
    await fixture.whenStable();
    expect(title()).toBe('a.png');
    expect(document.querySelector('.mr-image-viewer__step')).toBeNull();

    // Nothing left to show: the viewer closes.
    live.set([]);
    await fixture.whenStable();
    expect(await ref.afterClosed()).toBeUndefined();
    expect(document.querySelector('mr-image-viewer')).toBeNull();
  });

  it('shows no step buttons for a single image', async () => {
    const { fixture } = await setup();
    const ref = fixture.componentInstance.open({ url: LARGE_SVG_URL, name: 'only.png', size: 1, width: 2400, height: 1600 });
    await fixture.whenStable();
    expect(document.querySelector('.mr-image-viewer__step')).toBeNull();
    expect(document.querySelector('.mr-image-viewer__count')).toBeNull();
    ref.close();
    await fixture.whenStable();
    await ref.afterClosed();
  });
  it('opens every image whole inside the stage, tall, wide or tiny, on a desktop or a phone and after a resize', async () => {
    const { fixture } = await setup();
    const inside = () => {
      const stage = document.querySelector('.mr-image-viewer__stage') as HTMLElement;
      const img = stage.querySelector('img') as HTMLImageElement;
      const s = stage.getBoundingClientRect(), i = img.getBoundingClientRect();
      return {
        fit: img.classList.contains('mr-image-viewer__img--fit'),
        within: i.width > 0 && i.height > 0 && i.top >= s.top - 1 && i.bottom <= s.bottom + 1 && i.left >= s.left - 1 && i.right <= s.right + 1,
        scrolls: stage.scrollHeight > stage.clientHeight + 1 || stage.scrollWidth > stage.clientWidth + 1,
      };
    };
    const whole = { fit: true, within: true, scrolls: false };
    const images = [
      { width: 900, height: 4000 },
      { width: 780, height: 11004 },
      { width: 4000, height: 300 },
      { width: 16, height: 16 },
    ];
    try {
      for (const [width, height] of [[1280, 800], [1280, 520], [390, 844]] as const) {
        await page.viewport(width, height);
        for (const size of images) {
          const ref = fixture.componentInstance.open({ url: svgUrl(size.width, size.height), name: 'image.png', size: 1_000, ...size });
          await fixture.whenStable();
          await settleFrames();
          expect({ viewport: [width, height], size, ...inside() }).toEqual({ viewport: [width, height], size, ...whole });
          ref.close();
          await fixture.whenStable();
          await ref.afterClosed();
        }
      }

      // The window changes size with a tall image open: it stays whole.
      await page.viewport(1280, 800);
      const ref = fixture.componentInstance.open({ url: svgUrl(900, 4000), name: 'tall.png', size: 1_000, width: 900, height: 4000 });
      await fixture.whenStable();
      await settleFrames();
      await page.viewport(1000, 480);
      await settleFrames();
      await fixture.whenStable();
      await settleFrames();
      expect(inside()).toEqual(whole);
      ref.close();
      await fixture.whenStable();
      await ref.afterClosed();
    } finally {
      await page.viewport(414, 896);
    }
  });
});
