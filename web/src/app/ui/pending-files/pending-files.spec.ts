import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { PendingFiles } from './pending-files';
import { PendingFilesHarness } from './pending-files.harness';
import type { PendingFileView } from './pending-files.model';

@Component({
  imports: [PendingFiles],
  template: `
    <ul
      mrPendingFiles
      [files]="files()"
      (remove)="removed.push($event)"
      (retry)="retried.push($event)"
    ></ul>
  `,
})
class PendingFilesHost {
  readonly files = signal<readonly PendingFileView[]>([]);
  readonly removed: string[] = [];
  readonly retried: string[] = [];
}

describe('ul[mrPendingFiles]', () => {
  async function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            actions: { retry: 'Retry', close: 'Close', cancel: 'Cancel', confirm: 'Confirm' },
          }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);
    const fixture = TestBed.createComponent(PendingFilesHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(PendingFilesHarness);
    return { fixture, harness };
  }

  it('renders per-file role="status", supports retry on failed, and emits remove', async () => {
    const { fixture, harness } = await setup();

    fixture.componentInstance.files.set([
      { key: 'f1', name: 'shot.png', size: 2048, status: 'uploading' },
      { key: 'f2', name: 'notes.txt', size: 512, status: 'ready' },
      { key: 'f3', name: 'broken.bin', size: 1024, status: 'failed', error: 'File too large' },
    ]);
    await fixture.whenStable();

    expect((await harness.getItems()).length).toBe(3);
    expect(await harness.getStatusTexts()).toEqual(['Uploading…', '512 B', 'File too large']);

    await harness.clickRetry(0);
    expect(fixture.componentInstance.retried).toEqual(['f3']);

    await harness.clickRemove(1);
    expect(fixture.componentInstance.removed).toEqual(['f2']);
  });
});
