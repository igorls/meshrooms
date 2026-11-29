import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { PairCommander, PhoneLink } from '@domain/browser/phone-pairing';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import {
  PhoneCodeEntry,
  PhoneCopy,
  PhoneLanding,
  PhonePairingRun,
} from './phone';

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

describe('phone pairing & landing', () => {
  function createPlane(): DataPlane {
    return {
      isLocal: false,
      label: 'browser',
      command: vi.fn(async () => ({})),
      events: () => () => {},
    } as unknown as DataPlane;
  }

  async function configure(extraProviders: unknown[] = []) {
    const plane = createPlane();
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
    return { plane };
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
});
