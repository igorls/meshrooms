import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BlobUrls } from '../../platform/blob-urls';
import { DialogHarness } from '../dialog/dialog.harness';
import { Attachments } from './attachments';
import { AttachmentsHarness } from './attachments.harness';
import type { AttachmentView } from './attachments.model';

const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
  0, 0, 31, 21, 196, 137,
]);

@Component({
  imports: [Attachments],
  template: `
    @if (show()) {
      <mr-attachments
        [items]="items()"
        author="Igor"
        (open)="opened.push($event)"
        (fetch)="fetched.push($event)"
      />
    }
  `,
})
class AttachmentsHost {
  readonly show = signal(true);
  readonly items = signal<readonly AttachmentView[]>([]);
  readonly opened: AttachmentView[] = [];
  readonly fetched: AttachmentView[] = [];
}

describe('mr-attachments', () => {
  async function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            actions: { close: 'Close', cancel: 'Cancel', confirm: 'Confirm' },
          }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);
    const fixture = TestBed.createComponent(AttachmentsHost);
    await fixture.whenStable();
    const loader = TestbedHarnessEnvironment.loader(fixture);
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    return { fixture, loader, rootLoader };
  }

  it('acquires/releases BlobUrls for visible rows, reserves aspect-ratio, and opens ImageViewerDialog via DialogService', async () => {
    const { fixture, loader, rootLoader } = await setup();
    const blobUrls = TestBed.inject(BlobUrls);
    const acquireSpy = vi.spyOn(blobUrls, 'acquire');
    const releaseSpy = vi.spyOn(blobUrls, 'release');

    const imgBlob = new Blob([PNG_BYTES], { type: 'image/png' });
    const pdfBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' });

    fixture.componentInstance.items.set([
      {
        ref: {
          id: '00000000-0000-4000-8000-000000000001',
          name: 'diagram.png',
          type: 'image/png',
          size: 4096,
          sha256: 'a'.repeat(64),
          width: 800,
          height: 400,
        },
        status: 'ready',
        displayKind: 'image',
        blob: imgBlob,
      },
      {
        ref: {
          id: '00000000-0000-4000-8000-000000000002',
          name: 'pending.png',
          type: 'image/png',
          size: 8192,
          sha256: 'b'.repeat(64),
          width: 1600,
          height: 900,
        },
        status: 'on-demand',
        note: 'Load image · 8 KB',
      },
      {
        ref: {
          id: '00000000-0000-4000-8000-000000000003',
          name: 'spec.pdf',
          type: 'application/pdf',
          size: 2048,
          sha256: 'c'.repeat(64),
        },
        status: 'ready',
        displayKind: 'file',
        blob: pdfBlob,
      },
    ]);
    await fixture.whenStable();

    expect(acquireSpy).toHaveBeenCalledTimes(2);
    const harness = await loader.getHarness(AttachmentsHarness);
    const buttons = await harness.getImageButtons();
    expect(buttons.length).toBe(2);

    const readyBtn = fixture.nativeElement.querySelector('button.mr-attachments__image') as HTMLButtonElement;
    expect(readyBtn.style.aspectRatio).toBe('800 / 400');

    const waitingBtn = fixture.nativeElement.querySelector(
      'button.mr-attachments__image--waiting'
    ) as HTMLButtonElement;
    expect(waitingBtn.style.aspectRatio).toBe('1600 / 900');

    // Clicking on-demand emits fetch
    await buttons[1].click();
    expect(fixture.componentInstance.fetched.length).toBe(1);

    // Clicking ready image emits open and opens ImageViewerDialog via DialogService
    await buttons[0].click();
    await fixture.whenStable();
    expect(fixture.componentInstance.opened.length).toBe(1);

    const dialogHarness = await rootLoader.getHarness(DialogHarness);
    expect(await dialogHarness.isOpen()).toBe(true);
    expect(document.querySelector('mr-image-viewer')).toBeTruthy();

    // Close dialog via Escape
    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await fixture.whenStable();

    // Hiding/destroying row releases BlobUrls
    fixture.componentInstance.show.set(false);
    await fixture.whenStable();
    expect(releaseSpy).toHaveBeenCalledWith(`att:${'a'.repeat(64)}`);
    expect(releaseSpy).toHaveBeenCalledWith(`att:${'c'.repeat(64)}`);
  });
});
