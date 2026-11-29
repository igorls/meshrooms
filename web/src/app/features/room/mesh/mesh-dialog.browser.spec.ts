import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DialogService } from '../../../ui/dialog/dialog';
import { DialogHarness } from '../../../ui/dialog/dialog.harness';
import { openMeshDialog, type MeshDialogResult } from './mesh-dialog';

@Component({
  template: `<button type="button" (click)="launch()">Open mesh</button>`,
})
class MeshBrowserHost {
  private readonly dialogs = inject(DialogService);
  lastResult: MeshDialogResult | undefined;

  async launch(): Promise<void> {
    const ref = openMeshDialog(this.dialogs, {
      roomId: 'room-1',
      members: [
        { id: 'm-1', name: 'Alice', role: 'human' },
        { id: 'a-1', name: 'Ada', role: 'agent', operatorId: 'm-1', harness: 'claude' },
      ],
      devices: [
        { id: 'd-1', memberId: 'm-1', label: 'Browser', publicKey: 'pk-1', admittedAt: 1 },
        { id: 'd-2', memberId: 'a-1', label: 'cli', publicKey: 'pk-2', admittedAt: 2 },
      ],
      connected: ['d-1', 'd-2'],
      memberId: 'm-1',
    });
    this.lastResult = await ref.afterClosed();
  }
}

describe('mr-mesh-dialog (browser)', () => {
  async function setup() {
    const plane = {
      isLocal: false,
      label: 'browser',
      paths: vi.fn(async () => ({ 'd-2': 'turn' as const })),
      command: vi.fn(async () => ({})),
      events: () => () => {},
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(MeshBrowserHost);
    await fixture.whenStable();
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    return { fixture, rootLoader };
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    document.querySelectorAll('mr-dialog-host').forEach(el => el.remove());
  });

  it('opens with DialogService sheet-compact presentation, switches to Connections, and restores focus on Escape', async () => {
    const { fixture, rootLoader } = await setup();
    document.documentElement.setAttribute('data-theme', 'dark');

    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();

    const pending = fixture.componentInstance.launch();
    await fixture.whenStable();

    const harness = await rootLoader.getHarness(DialogHarness);
    expect(await harness.isOpen()).toBe(true);
    const classes = await harness.getClasses();
    expect(classes).toContain('mr-dialog--mesh');
    expect(classes).toContain('mr-dialog--sheet-compact');

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const linksBtn = dialog.querySelectorAll('mr-segmented-toggle button')[1] as HTMLButtonElement;
    linksBtn.click();
    await fixture.whenStable();

    expect(dialog.querySelector('mr-mesh-legend')).toBeTruthy();

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await fixture.whenStable();
    await pending;

    expect(document.querySelector('dialog[mrDialog]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
