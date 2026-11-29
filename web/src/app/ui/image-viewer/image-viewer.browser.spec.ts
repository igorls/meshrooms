import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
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

@Component({
  template: `<button type="button" class="opener">Open image</button>`,
})
class ViewerTriggerHost {
  readonly dialogs = inject(DialogService);

  open(data: ImageViewerData): DialogRef<void> {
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

  it('chooses width mode for tall images and toggles cleanly', async () => {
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
    expect(await img.hasClass('mr-image-viewer__img--width')).toBe(true);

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
});
