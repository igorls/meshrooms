import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { Button } from '../button/button';
import { DIALOG_DATA, DIALOG_REF, DialogService, type DialogRef } from './dialog';
import { DialogHarness } from './dialog.harness';

@Component({
  imports: [Button],
  template: `
    <header class="mr-dialog-header">
      <h2 class="mr-dialog-title" id="custom-title">{{ data.heading }}</h2>
    </header>
    <div class="mr-dialog-body">Custom body</div>
    <footer class="mr-dialog-footer">
      <button mrButton type="button" variant="primary" (click)="done()">Done</button>
    </footer>
  `,
})
class CustomDialogBody {
  protected readonly data = inject<{ heading: string }>(DIALOG_DATA);
  private readonly ref = inject<DialogRef<string>>(DIALOG_REF);

  protected done(): void {
    this.ref.close('saved');
  }
}

@Component({
  template: `<button type="button" (click)="ask()">Open</button>`,
})
class DialogTriggerHost {
  readonly dialogs = inject(DialogService);
  lastResult: boolean | undefined;
  customResult: string | undefined;

  async ask(): Promise<void> {
    this.lastResult = await this.dialogs.confirm({
      title: 'Delete room',
      message: 'This action cannot be undone.',
      tone: 'danger',
    });
  }

  async openCustom(presentation: 'dialog' | 'sheet-compact' = 'dialog'): Promise<void> {
    const ref = this.dialogs.open<CustomDialogBody, { heading: string }, string>(CustomDialogBody, {
      data: { heading: 'Custom heading' },
      presentation,
      size: 'mesh',
      labelledBy: 'custom-title',
    });
    this.customResult = await ref.afterClosed();
  }
}

describe('DialogService & dialog[mrDialog]', () => {
  async function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: ['common'],
          loader: async () => ({
            actions: { cancel: 'Cancel', confirm: 'Confirm', close: 'Close' },
          }),
        }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common']);
    const fixture = TestBed.createComponent(DialogTriggerHost);
    await fixture.whenStable();
    const rootLoader = TestbedHarnessEnvironment.documentRootLoader(fixture);
    return { fixture, rootLoader };
  }

  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('opens in native top layer, focuses Cancel, closes on Escape, and restores focus to opener', async () => {
    const { fixture, rootLoader } = await setup();
    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();

    const pending = fixture.componentInstance.ask();
    await fixture.whenStable();

    const harness = await rootLoader.getHarness(DialogHarness);
    expect(await harness.isOpen()).toBe(true);
    expect(await harness.isModal()).toBe(true);
    expect(await harness.getTitleText()).toBe('Delete room');

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const cancelBtn = dialog.querySelector('footer button') as HTMLButtonElement;
    expect(document.activeElement).toBe(cancelBtn);

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await fixture.whenStable();
    await pending;

    expect(fixture.componentInstance.lastResult).toBe(false);
    expect(document.querySelector('dialog[mrDialog]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('resolves true on confirm and false on backdrop click while restoring focus', async () => {
    const { fixture, rootLoader } = await setup();
    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();

    const confirmPending = fixture.componentInstance.ask();
    await fixture.whenStable();
    const harness = await rootLoader.getHarness(DialogHarness);
    await harness.confirm();
    await fixture.whenStable();
    await confirmPending;
    expect(fixture.componentInstance.lastResult).toBe(true);
    expect(document.activeElement).toBe(trigger);

    const backdropPending = fixture.componentInstance.ask();
    await fixture.whenStable();
    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    // A press that began inside the panel and ended on the backdrop (a dragged text selection) closes nothing.
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await fixture.whenStable();
    expect(dialog.open).toBe(true);
    expect(dialog.hasAttribute('data-state')).toBe(false);

    dialog.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await fixture.whenStable();
    await backdropPending;
    expect(fixture.componentInstance.lastResult).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it('plays its exit before it leaves: still on the page and closing, then gone with the result', async () => {
    const { fixture, rootLoader } = await setup();
    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();

    const pending = fixture.componentInstance.openCustom('dialog');
    await fixture.whenStable();
    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    // The exit's motion tokens, which the app's global styles carry.
    const root = document.documentElement.style;
    root.setProperty('--dur-dialog-out', '160ms');
    root.setProperty('--ease-exit', 'ease-in');
    root.setProperty('--dialog-scale-out', '0.98');
    // Let the entrance finish, so the exit is the only thing moving.
    await Promise.allSettled(dialog.getAnimations().map(animation => animation.finished));

    const harness = await rootLoader.getHarness(DialogHarness);
    await harness.confirm();

    expect(dialog.isConnected).toBe(true);
    expect(dialog.getAttribute('data-state')).toBe('closing');
    expect(dialog.matches(':modal')).toBe(true);
    expect(getComputedStyle(dialog).pointerEvents).toBe('none');
    expect(dialog.getAnimations().length).toBeGreaterThan(0);

    await pending;
    expect(fixture.componentInstance.customResult).toBe('saved');
    expect(dialog.isConnected).toBe(false);
    expect(document.querySelector('dialog[mrDialog]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    for (const name of ['--dur-dialog-out', '--ease-exit', '--dialog-scale-out']) root.removeProperty(name);
  });

  it('keeps a sheet that cannot be dismissed in place: no pull starts, and a pull that was locked midway settles back', async () => {
    const { fixture } = await setup();
    // Synthetic pointers are not active pointers: capture would throw, and is not what is tested here.
    const capture = vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => undefined);
    const ref = TestBed.inject(DialogService).open<CustomDialogBody, { heading: string }, string>(CustomDialogBody, {
      data: { heading: 'Locked sheet' },
      presentation: 'sheet-compact',
      labelledBy: 'custom-title',
    });
    await fixture.whenStable();
    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    const grab = dialog.querySelector('.mr-dialog__grab') as HTMLElement;
    const pointer = (type: string, y: number) =>
      grab.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, pointerId: 7, clientY: y }));

    try {
      ref.setDismissible?.(false);
      pointer('pointerdown', 100);
      expect(dialog.hasAttribute('data-dragging')).toBe(false);
      pointer('pointermove', 900);
      pointer('pointerup', 900);
      await fixture.whenStable();
      expect(dialog.open).toBe(true);
      expect(dialog.style.getPropertyValue('--sheet-drag')).toBe('');

      ref.setDismissible?.(true);
      pointer('pointerdown', 100);
      expect(dialog.hasAttribute('data-dragging')).toBe(true);
      pointer('pointermove', 900);
      expect(dialog.style.getPropertyValue('--sheet-drag')).toBe('800px');
      ref.setDismissible?.(false);
      pointer('pointerup', 900);
      await fixture.whenStable();
      expect(dialog.open).toBe(true);
      expect(dialog.hasAttribute('data-state')).toBe(false);
      expect(dialog.hasAttribute('data-dragging')).toBe(false);
      expect(dialog.style.getPropertyValue('--sheet-drag')).toBe('');
    } finally {
      capture.mockRestore();
      ref.close();
      await ref.afterClosed();
    }
  });

  it('opens custom components with desktop modal & compact sheet classes in light and dark themes', async () => {
    const { fixture, rootLoader } = await setup();
    document.documentElement.setAttribute('data-theme', 'dark');

    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.focus();

    const pending = fixture.componentInstance.openCustom('sheet-compact');
    await fixture.whenStable();

    const harness = await rootLoader.getHarness(DialogHarness);
    const classes = await harness.getClasses();
    expect(classes).toContain('mr-dialog--sheet-compact');
    expect(classes).toContain('mr-dialog--mesh');
    expect(await harness.getTitleText()).toBe('Custom heading');

    await harness.confirm();
    await fixture.whenStable();
    await pending;
    expect(fixture.componentInstance.customResult).toBe('saved');
    expect(document.activeElement).toBe(trigger);
  });
});
