import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DialogService } from '../../../ui/dialog/dialog';
import { DialogHarness } from '../../../ui/dialog/dialog.harness';
import { TabSwitchHarness } from '../../../ui/tab-switch/tab-switch.harness';
import { openInviteDialog, type InviteDialogResult } from './invite-dialog';

@Component({
  template: `<button type="button" (click)="launch()">Invite</button>`,
})
class InviteBrowserHost {
  private readonly dialogs = inject(DialogService);
  lastResult: InviteDialogResult | undefined;

  async launch(): Promise<void> {
    const ref = openInviteDialog(this.dialogs, {
      roomId: 'room-1',
      roomTitle: 'Design Sync',
      roomOrigin: 'https://example.test',
      shareUrl: 'https://example.test/r/room-1#key=abc',
      isLocal: false,
      historyForNewcomers: false,
      host: true,
      agentVersion: '1.2.3',
      phone: {
        rooms: [{ id: 'room-1', title: 'Design Sync' }],
        name: 'Alice',
        device: 'dev-1',
      },
    });
    this.lastResult = await ref.afterClosed();
  }
}

describe('mr-invite-dialog (browser)', () => {
  async function setup() {
    const plane = {
      isLocal: false,
      label: 'browser',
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
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'invite', 'pairing']);
    const fixture = TestBed.createComponent(InviteBrowserHost);
    await fixture.whenStable();
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    return { fixture, rootLoader };
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    document.querySelectorAll('mr-dialog-host').forEach(el => el.remove());
  });

  it('opens in sheet-compact modal, keeps stage panels grid-stacked without display:none, supports Aria Listbox arrow keys, and restores focus', async () => {
    const { fixture, rootLoader } = await setup();
    document.documentElement.setAttribute('data-theme', 'dark');

    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();

    const pending = fixture.componentInstance.launch();
    await fixture.whenStable();

    const dialogHarness = await rootLoader.getHarness(DialogHarness);
    const classes = await dialogHarness.getClasses();
    expect(classes).toContain('mr-dialog--invite');
    expect(classes).toContain('mr-dialog--sheet-compact');

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const panels = Array.from(dialog.querySelectorAll('.mr-invite-stage__panel')) as HTMLElement[];
    expect(panels.length).toBe(3);
    for (const panel of panels) {
      expect(getComputedStyle(panel).display).not.toBe('none');
    }
    expect(getComputedStyle(panels[1]!).visibility).toBe('hidden');
    expect(panels[1]!.hasAttribute('inert')).toBe(true);

    const tabs = await rootLoader.getHarness(TabSwitchHarness);
    await tabs.selectTab(/An AI agent/);
    await fixture.whenStable();

    expect(panels[1]!.classList.contains('is-active')).toBe(true);
    expect(panels[1]!.hasAttribute('inert')).toBe(false);

    // Arrow key navigation inside horizontal Aria Listbox moves focus & selection.
    const chips = Array.from(dialog.querySelectorAll('mr-agent-invite [ngOption]')) as HTMLButtonElement[];
    chips[0]!.click();
    chips[0]!.focus();
    await fixture.whenStable();
    chips[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await fixture.whenStable();
    expect(document.activeElement).toBe(chips[1]);
    expect(chips[1]!.classList.contains('is-selected')).toBe(true);

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await fixture.whenStable();
    await pending;

    expect(document.querySelector('dialog[mrDialog]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
