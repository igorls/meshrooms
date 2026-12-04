import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { PairCommander, PhoneLink } from '@domain/browser/phone-pairing';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { DialogService } from '../../ui/dialog/dialog';
import {
  PhoneCodeEntry,
  PhoneCopy,
  PhoneLanding,
  PhonePairingRun,
} from './phone';
import { openPhoneDialog, type PhoneDialogResult } from './phone-dialog';

@Component({
  imports: [PhoneCodeEntry],
  template: `<mr-phone-code-entry [defaultOpen]="true" [command]="command" (linked)="links.push($event)" />`,
})
class CodeEntryHost {
  readonly links: PhoneLink[] = [];
  command: PairCommander = vi.fn(async () => ({ offer: 'https://example.test/rooms#p=abc' }));
}

@Component({
  imports: [PhoneLanding],
  template: `<mr-phone-landing [link]="link()" [viaCode]="true" (leave)="left = left + 1" />`,
})
class LandingHost {
  readonly link = signal<PhoneLink | 'invalid'>('invalid');
  left = 0;
}

@Component({
  template: `<button type="button">Connect phone</button>`,
})
class PhoneDialogHost {
  readonly dialogs = inject(DialogService);
  lastResult: PhoneDialogResult | undefined;

  async open(withOnUseCode = false): Promise<void> {
    const ref = openPhoneDialog(this.dialogs, {
      rooms: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Core Team' }],
      name: 'Alice',
      device: 'b'.repeat(64),
      ...(withOnUseCode ? { onUseCode: () => {} } : {}),
    });
    this.lastResult = await ref.afterClosed();
  }
}

describe('phone pairing & landing', () => {
  function createPlane() {
    const command = vi.fn<DataPlane['command']>(async () => ({}));
    const plane = {
      isLocal: false,
      label: 'browser',
      command,
      events: () => () => {},
    } as unknown as DataPlane;
    return { plane, command };
  }

  async function configure(extraProviders: unknown[] = []) {
    const { plane, command } = createPlane();
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: plane },
        PhoneCopy,
        PhonePairingRun,
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        ...extraProviders,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'pairing']);
    return { plane, command };
  }

  it('PhonePairingRun releases and zeroes secret buffer cleanly', async () => {
    await configure();
    const runSvc = TestBed.inject(PhonePairingRun);
    runSvc.configure({
      active: true,
      rooms: [{ id: 'room-1', title: 'Room 1' }],
      name: 'Alice',
      device: 'dev-1',
    });
    await runSvc.start('qr');

    const held = (runSvc as unknown as { held?: { secret: Uint8Array; stopped: boolean } }).held;
    expect(held).toBeTruthy();
    expect(held!.secret.some(b => b !== 0)).toBe(true);
    expect(runSvc.pending()).toBe(true);

    runSvc.release();
    expect(held!.stopped).toBe(true);
    expect(held!.secret.every(b => b === 0)).toBe(true);
  });

  it('PhonePairingRun.confirm() surfaces per-room device-limit errors instead of confirmRateLimited and continues linking other rooms', async () => {
    const { command } = await configure();
    const runSvc = TestBed.inject(PhonePairingRun);

    // 1. Single room hits 429 member-device-limit -> surfaces actionable device-limit message, not confirmRateLimited.
    command.mockRejectedValueOnce(
      Object.assign(new Error('Each person can have up to 4 devices in this room. Remove one first.'), {
        status: 429,
        code: 'member-device-limit',
      })
    );
    runSvc.configure({
      active: true,
      rooms: [{ id: 'room-1', title: 'Core Team' }],
      name: 'Alice',
      device: 'dev-1',
    });
    await runSvc.start('qr');
    await runSvc.confirm();
    expect(runSvc.run()?.stage).toBe('confirm');
    expect(runSvc.run()?.problem).toContain('maximum of 4 devices in this room');
    expect(runSvc.run()?.problem).toContain('Room details');
    expect(runSvc.run()?.problem).not.toContain('Too many tries');
    expect(runSvc.run()?.results['room-1']).toEqual({
      state: 'failed',
      problem: 'You already have the maximum of 4 devices in this room. Open Room details → You → Manage your devices to remove an unused one, then try again.',
    });

    // 2. First room hits 429 room-device-limit, second room joins -> done with per-room failure reason preserved.
    command.mockImplementation(async (roomId: string) => {
      if (roomId === 'room-1') {
        throw Object.assign(new Error('This room has reached its device limit.'), {
          status: 429,
          code: 'room-device-limit',
        });
      }
      return { admitted: true };
    });
    runSvc.configure({
      active: true,
      rooms: [
        { id: 'room-1', title: 'Core Team' },
        { id: 'room-2', title: 'Design Sync' },
      ],
      name: 'Alice',
      device: 'dev-1',
    });
    await runSvc.start('qr');
    await runSvc.confirm();
    expect(runSvc.run()?.stage).toBe('done');
    expect(runSvc.run()?.results).toEqual({
      'room-1': {
        state: 'failed',
        problem: 'This room has reached its maximum device limit. Ask the room host to remove an unused device, then try again.',
      },
      'room-2': { state: 'joined' },
    });

    // 3. Real 429 too-many-link-failures still reports confirmRateLimited.
    command.mockRejectedValue(
      Object.assign(new Error('Too many wrong device codes.'), {
        status: 429,
        code: 'too-many-link-failures',
      })
    );
    await runSvc.start('qr');
    await runSvc.confirm();
    expect(runSvc.run()?.stage).toBe('confirm');
    expect(runSvc.run()?.problem).toBe('Too many tries. Wait a few minutes, then confirm again.');
    runSvc.release([]);
  });

  it('PhonePairingRun.showWords() maps only real rate limits to tooManyTries', async () => {
    const { command } = await configure();
    const runSvc = TestBed.inject(PhonePairingRun);
    runSvc.configure({
      active: true,
      rooms: [{ id: 'room-1', title: 'Core Team' }],
      name: 'Alice',
      device: 'dev-1',
    });
    await runSvc.start('qr');

    command.mockRejectedValueOnce(
      Object.assign(new Error('This room has reached its device limit.'), {
        status: 429,
        code: 'room-device-limit',
      })
    );
    await runSvc.showWords(false);
    expect(runSvc.run()?.problem).toContain('maximum device limit');

    command.mockRejectedValueOnce(
      Object.assign(new Error('Too many wrong device codes.'), {
        status: 429,
        code: 'too-many-link-failures',
      })
    );
    await runSvc.showWords(false);
    expect(runSvc.run()?.problem).toBe('Too many tries. Wait a few minutes, then try again.');
    runSvc.release([]);
  });

  it('PhoneCodeEntry checks 10-character code and shows reachError on command failure', async () => {
    await configure();
    const fixture = TestBed.createComponent(CodeEntryHost);
    fixture.componentInstance.command = vi.fn(async () => {
      throw new Error('');
    });
    await fixture.whenStable();

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = 'ABCDE-FGHJK';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();

    const submitBtn = fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement;
    submitBtn.click();
    await vi.waitFor(() => {
      expect(fixture.componentInstance.command).toHaveBeenCalled();
    });
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('Couldn’t reach Meshrooms');
  });

  it('PhoneLanding renders invalid notice for bad links and emits leave', async () => {
    await configure();
    const fixture = TestBed.createComponent(LandingHost);
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('This code can’t be used');
    const btn = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    btn.click();
    await fixture.whenStable();
    expect(fixture.componentInstance.left).toBe(1);
  });

  it('PhoneDialog renders a dedicated Connect your phone header with no Invite title or tabs', async () => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: () => ({
          matches: false,
          media: '',
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }),
      });
    }
    if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }

    await configure();
    const fixture = TestBed.createComponent(PhoneDialogHost);
    const pending = fixture.componentInstance.open(false);
    await fixture.whenStable();

    const dialog = document.querySelector('dialog[mrDialog]') as HTMLDialogElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('#mr-phone-dialog-title')?.textContent?.trim()).toBe('Connect your phone');
    expect(dialog.textContent).not.toContain('Invite to');
    expect(dialog.querySelector('mr-tab-switch')).toBeNull();
    expect(dialog.querySelector('svg[mrQrCode]')).toBeTruthy();
    expect(dialog.textContent).not.toContain('Use a long device code');

    (dialog.querySelector('button.mr-btn--close') as HTMLButtonElement).click();
    await fixture.whenStable();
    await pending;
    expect(fixture.componentInstance.lastResult).toEqual({ action: 'closed' });
    document.querySelectorAll('mr-dialog-host').forEach(el => el.remove());
  });
});
