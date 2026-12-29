import { Component, inject, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { PairCommander, PhoneLink } from '@domain/browser/phone-pairing';
import { encodeSecret } from '@domain/browser/pairing';
import { linkedInClosedRoomError } from '@domain/browser/errors';
import { phoneKeys } from '@domain/browser/phone-pairing';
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
import { PhonePairing } from './phone-pairing';
import type { RoomTrustView } from '../../data-plane/protocol.model';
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
  function createPlane(origins: Record<string, string> = {}) {
    const command = vi.fn<DataPlane['command']>(async () => ({}));
    const plane = {
      isLocal: false,
      label: 'browser',
      command,
      events: () => () => {},
      roomOrigin: (roomId: string) => origins[roomId] ?? 'https://example.test',
    } as unknown as DataPlane;
    return { plane, command };
  }

  async function configure(extraProviders: unknown[] = [], origins: Record<string, string> = {}) {
    const { plane, command } = createPlane(origins);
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

  it('PhonePairingRun points the phone at the rooms\' own service, so the app (on 127.0.0.1) pairs one too', async () => {
    await configure([], { 'room-1': 'https://rooms.example', 'room-2': 'https://rooms.example', 'room-3': 'https://elsewhere.example' });
    const runSvc = TestBed.inject(PhonePairingRun);
    runSvc.configure({
      active: true,
      rooms: [
        { id: 'room-1', title: 'Room 1' },
        { id: 'room-2', title: 'Room 2' },
        { id: 'room-3', title: 'Room 3' },
      ],
      name: 'Alice',
      device: 'd'.repeat(64),
    });
    await runSvc.start('qr');

    const url = new URL(runSvc.qrUrl());
    expect(url.origin).toBe('https://rooms.example');
    // One link names one service: a room on another one is left out of the choice.
    expect(runSvc.run()?.shown.map(r => r.id)).toEqual(['room-1', 'room-2']);
    expect(runSvc.run()?.chosen).toEqual(['room-1', 'room-2']);
    runSvc.release();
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
    expect(runSvc.run()?.problem).toContain('Room settings');
    expect(runSvc.run()?.problem).not.toContain('Too many tries');
    expect(runSvc.run()?.results['room-1']).toEqual({
      state: 'failed',
      problem: 'You already have the maximum of 4 devices in this room. Open Room settings › You in this room › Manage your devices to remove an unused one, then try again.',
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

  it('PhonePairingRun previews and links a phone by the link secret, keeps the bind key on this device, and says so when the phone cannot be verified', async () => {
    const { command } = await configure();
    const runSvc = TestBed.inject(PhonePairingRun);
    runSvc.configure({ active: true, rooms: [{ id: 'room-1', title: 'Core Team' }], name: 'Alice', device: 'd'.repeat(64) });
    await runSvc.start('qr');
    const held = (runSvc as unknown as { held: { secret: Uint8Array; keys: Promise<{ link: string; bind: string }> } }).held;
    const keys = await phoneKeys(held.secret);
    expect(await held.keys).toEqual(keys);
    // The code carries N; the room service is sent L, never N, and never B.
    expect(runSvc.qrUrl()).toContain(encodeSecret(held.secret));
    command.mockResolvedValueOnce({ preview: { requestId: 'r', label: 'iPhone (Safari)', publicKey: btoa('k'.repeat(65)), deviceId: 'e'.repeat(64), expiresAt: 1 } });
    await runSvc.showWords(false);
    expect(command).toHaveBeenLastCalledWith('room-1', 'link', { pairing: keys.link, phone: true, preview: true });
    expect(runSvc.run()?.stage).toBe('confirm');
    // Confirming hands the data plane the bind key and the key whose words were compared, which stay local there.
    command.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'device-code-unverified' }));
    await runSvc.confirm();
    expect(command).toHaveBeenLastCalledWith('room-1', 'link', { pairing: keys.link, phone: true, expectKey: btoa('k'.repeat(65)), bindKey: keys.bind });
    expect(runSvc.run()?.results['room-1']).toEqual({ state: 'failed', problem: "The device this code added could not be verified. Remove any device you don't recognize and tell the host." });
    // A service from before the bind key: told the client is out of date, in the words used everywhere else.
    command.mockImplementation(async (_room, _action, payload) => {
      if ((payload as { preview?: boolean }).preview) throw Object.assign(new Error('x'), { status: 426, code: 'upgrade-required' });
      return {};
    });
    await runSvc.start('qr');
    await runSvc.showWords(false);
    expect(runSvc.run()?.problem).toBe('This Meshrooms client is out of date. Reload to upgrade.');
    runSvc.release([]);
  });

  async function linkedPhone(rooms: readonly { id: string; title: string }[], trust: ReturnType<typeof signal<RoomTrustView>>,
    devices = signal<readonly { id: string }[]>([{ id: 'd-host' }, { id: 'd-phone' }]), admitted = true, local = false, forged = false) {
    const { command } = await configure();
    await TestBed.inject(TranslationService).ensureNamespaces(['pane']);
    // The room open here links the phone and checks its key; any other is not open here, so nothing vouches for it. The
    // desktop app's local API answers as pageAnswer does: the id only, of a phone the app checked the proof of.
    command.mockImplementation(async (roomId: string, _action, payload) => {
      if ((payload as { revoke?: boolean }).revoke) return {};
      if (roomId === 'room-1') return local ? { ok: true, admitted, linked: { id: 'd-phone' } } : { admitted, linked: { id: 'd-phone', publicKey: 'k', requestId: 'r1' } };
      if (forged) throw Object.assign(new Error('linked'), { status: 409, code: 'device-linked-room-closed' });
      throw linkedInClosedRoomError('linked, not confirmed');
    });
    const fixture = TestBed.createComponent(PhonePairing);
    const notices: string[] = [];
    fixture.componentInstance.notice.subscribe(text => notices.push(text));
    fixture.componentRef.setInput('rooms', rooms);
    fixture.componentRef.setInput('name', 'Alice');
    fixture.componentRef.setInput('device', 'd'.repeat(64));
    fixture.componentRef.setInput('active', true);
    fixture.componentRef.setInput('openRoom', { id: 'room-1', trust, devices });
    await fixture.whenStable();
    const runSvc = fixture.debugElement.injector.get(PhonePairingRun);
    await vi.waitFor(() => expect(runSvc.run()?.stage).toBe('qr'));
    await runSvc.confirm();
    await fixture.whenStable();
    const text = () => fixture.nativeElement.textContent as string;
    const states = () => [...fixture.nativeElement.querySelectorAll('.mr-pairing-room-status')].map(el => (el as HTMLElement).textContent?.trim());
    const waiting = () => (fixture.nativeElement.querySelector('[data-pairing-waiting]') as HTMLElement | null)?.textContent?.trim();
    return { fixture, runSvc, notices, text, states, waiting };
  }

  it('PhonePairing says connected only where the roster lists the phone, and what it waits for elsewhere', async () => {
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host', certified: ['d-phone'] });
    const { runSvc, notices, text, states, waiting, fixture } = await linkedPhone([{ id: 'room-1', title: 'Core Team' }, { id: 'room-2', title: 'Design Sync' }], trust);
    expect(runSvc.run()?.stage).toBe('done');
    expect(text()).toContain('Your phone is linked');
    expect(text()).not.toContain('Your phone is connected');
    // Certified here, so the host's device lists it on its own; the room not open here needs the host's confirmation.
    expect(states()).toEqual(['Linked, waiting for the host’s device', 'Linked, ask the host to confirm it']);
    expect(waiting()).toBe('Linked, not listed yet. Ask the room’s host to choose “Confirm their device” for you in the members list.');
    expect(notices).toEqual(['Your phone is linked. It can read and send in a room once the room’s host lists it.']);

    // The host's device signs a roster that lists it: that room says connected, with no reload; the other still waits.
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(states()).toEqual(['Connected', 'Linked, ask the host to confirm it']);
    expect(text()).toContain('Your phone is linked');
    runSvc.release([]);
  });

  it('PhonePairing takes no room-closed code from the room service as linked: only this device says that', async () => {
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host', certified: ['d-phone'] });
    const { runSvc, states } = await linkedPhone([{ id: 'room-1', title: 'Core Team' }, { id: 'room-2', title: 'Design Sync' }], trust, undefined, true, false, true);
    expect(runSvc.run()?.results['room-2']?.state).toBe('failed');
    expect(states()).not.toContain('Linked, ask the host to confirm it');
    runSvc.release([]);
  });

  it('PhonePairing says the phone is connected once every room it joined lists it, and names the host action while it waits', async () => {
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host', certified: ['d-phone'] });
    const { runSvc, text, states, waiting, fixture } = await linkedPhone([{ id: 'room-1', title: 'Core Team' }], trust);
    expect(states()).toEqual(['Linked, waiting for the host’s device']);
    expect(waiting()).toBe('Linked. It can read and send once the host’s device lists it, which happens by itself when that device is online.');
    // Nothing vouches for its key after all (the host's roster dropped the certificate): the host confirms it by hand.
    trust.set({ unconfirmed: ['d-phone'], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(states()).toEqual(['Linked, ask the host to confirm it']);
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(states()).toEqual(['Connected']);
    expect(text()).toContain('Your phone is connected');
    expect(waiting()).toBeUndefined();
    runSvc.release([]);
  });

  it('PhonePairing, with the host approving devices: a room waiting for the host says connected once the roster lists the phone', async () => {
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host' });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-host' }]);
    const { runSvc, text, states, fixture } = await linkedPhone([{ id: 'room-1', title: 'Core Team' }], trust, devices, false);
    expect(states()).toEqual(['Waiting for the host']);
    expect(text()).not.toContain('Your phone is connected');
    // The host admitted it: listed by the room service, not by the roster yet.
    devices.set([...devices(), { id: 'd-phone' }]);
    trust.set({ ...trust(), unconfirmed: ['d-phone'] });
    await fixture.whenStable();
    expect(states()).toEqual(['Linked, not listed yet']);
    // The host's roster lists it: connected, with no reload.
    trust.set({ unconfirmed: [], waiting: false, host: 'd-host' });
    await fixture.whenStable();
    expect(states()).toEqual(['Connected']);
    expect(text()).toContain('Your phone is connected');
    runSvc.release([]);
  });

  it.each([true, false])('PhonePairing on the desktop app\'s page (admitted at once: %s) follows the id the app checked into its roster and says connected', async admitted => {
    const trust = signal<RoomTrustView>({ unconfirmed: [], waiting: false, host: 'd-host' });
    const devices = signal<readonly { id: string }[]>([{ id: 'd-host' }]);
    const { runSvc, text, states, fixture } = await linkedPhone([{ id: 'room-1', title: 'Core Team' }], trust, devices, admitted, true);
    expect(states()).toEqual([admitted ? 'Linked, not listed yet' : 'Waiting for the host']);
    expect(text()).not.toContain('Your phone is connected');
    // The host's runner listed the phone: the room (the runner's verified roster) lists it, with no reload.
    devices.set([...devices(), { id: 'd-phone' }]);
    await fixture.whenStable();
    expect(states()).toEqual(['Connected']);
    expect(text()).toContain('Your phone is connected');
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

  it('PhoneCodeEntry takes a 16-character code in groups of four, not the earlier 10, and shows reachError on command failure', async () => {
    // The code's slow derivation (600,000 PBKDF2 rounds) is not what this checks: a stand-in keeps the suite's load as it was.
    const derive = vi.spyOn(crypto.subtle, 'deriveBits').mockResolvedValue(new Uint8Array(32).buffer);
    await configure();
    const fixture = TestBed.createComponent(CodeEntryHost);
    fixture.componentInstance.command = vi.fn(async () => {
      throw new Error('');
    });
    await fixture.whenStable();

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    const submitBtn = fixture.nativeElement.querySelector('button[type="submit"]') as HTMLButtonElement;
    // The earlier ten-character code is not a whole code: the field does not take it as ready.
    input.value = 'ABCDE-FGHJK';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(input.value).toBe('ABCD-EFGH-JK');
    expect(submitBtn.disabled).toBe(true);
    // Pasted without dashes: shown in groups of four, and the field is long enough for the dashes.
    input.value = 'abcdefghjkmnpqrs';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(input.value).toBe('ABCD-EFGH-JKMN-PQRS');
    expect(input.getAttribute('maxlength')).toBe('19');
    expect(submitBtn.disabled).toBe(false);

    submitBtn.click();
    await vi.waitFor(() => {
      expect(fixture.componentInstance.command).toHaveBeenCalled();
    });
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('Couldn’t reach Meshrooms');
    derive.mockRestore();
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

  describe('PhoneLanding, waiting on a room whose host approves devices', () => {
    const ROOM = '11111111-1111-4111-8111-111111111111';
    const START = 1_764_460_800_000;
    let status: Record<string, unknown> | Promise<Record<string, unknown>>;
    let requestError: Error | undefined;

    afterEach(() => {
      requestError = undefined;
      vi.useRealTimers();
    });

    /** The landing on a scanned code, Connect pressed, with the room service answering `status` as `status` says. */
    async function connected() {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(START);
      const { plane, command } = await configure([provideRouter([])]);
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const publicKey = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))));
      // What the page asks this device to list among its rooms (a reload offers them); nothing of the code goes with it.
      const remembered = vi.fn<NonNullable<DataPlane['rememberJoined']>>(async () => true);
      Object.assign(plane, { control: { getSelf: async () => ({ id: 'a'.repeat(64), publicKey }) }, roomInfo: async () => ({ title: 'Core Team' }), rememberJoined: remembered });
      command.mockImplementation(async (_room, action) => {
        if (action === 'request' && requestError) throw requestError;
        return action === 'status' ? status : {};
      });
      const fixture = TestBed.createComponent(LandingHost);
      fixture.componentInstance.link.set({ secret: crypto.getRandomValues(new Uint8Array(32)), device: 'b'.repeat(64), name: 'Alice', rooms: [ROOM], expiresAt: START + 5 * 60_000 });
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Connect this phone'))!.click();
      // Asked (the words are made with WebCrypto, outside the fake clock): the page waits, checking.
      await vi.waitFor(() => {
        TestBed.tick();
        expect(el.querySelector('[aria-busy]')).toBeNull();
        expect(el.querySelector('h1')?.textContent).not.toContain('Connect this phone to your rooms?');
      });
      /** Lets `ms` pass a second at a time, as the app's one-second clock and scheduler would run it. */
      const pass = async (ms: number) => {
        for (let passed = 0; passed < ms; passed += 1_000) {
          await vi.advanceTimersByTimeAsync(1_000);
          TestBed.tick();
        }
        await fixture.whenStable();
      };
      const requests = () => command.mock.calls.filter(([, action]) => action === 'request').length;
      const statuses = () => command.mock.calls.filter(([, action]) => action === 'status').length;
      const heading = () => el.querySelector('h1')?.textContent?.trim();
      const openLink = () => el.querySelector<HTMLAnchorElement>(`a[href="/r/${ROOM}"]`);
      const backHome = () => [...el.querySelectorAll('button')].find(b => b.textContent?.includes('Back to Meshrooms'));
      return { el, pass, requests, statuses, heading, openLink, backHome, remembered };
    }
    const linked = (expiresAt = START + 10 * 60_000) => ({ request: { state: 'pending', linkedMemberId: 'm-1', expiresAt } });

    it('admitted while it waits: keeps checking past the code’s five minutes, then offers the room and nothing else', async () => {
      status = { request: { state: 'pending', expiresAt: START + 10 * 60_000 } };
      const page = await connected();
      expect(page.requests()).toBe(1);
      // The computer links it: the host has to admit it. Not "Not connected yet", and no way back offered.
      status = linked();
      await page.pass(6_000);
      expect(page.heading()).toBe('Waiting for the host');
      expect(page.el.querySelector('[data-host-wait]')?.textContent).toContain('Waiting for the host');
      expect(page.backHome()).toBeUndefined();
      // Past the code's own five minutes, the request (ten) still waits, and so does the page, checking.
      await page.pass(6 * 60_000);
      expect(page.heading()).toBe('Waiting for the host');
      const checked = page.statuses();
      await page.pass(5_000);
      expect(page.statuses()).toBeGreaterThan(checked);
      // Still waiting: nothing is listed, so a reload now lists no room this phone is not in.
      expect(page.remembered).not.toHaveBeenCalled();
      // The host admits it: the room is offered, and only the room.
      status = { memberId: 'm-1' };
      await page.pass(6_000);
      expect(page.heading()).toBe('Phone linked');
      expect(page.openLink()).not.toBeNull();
      expect(page.backHome()).toBeUndefined();
      // And listed among this device's rooms when admission is seen, before Open: a reload offers it in Recents.
      expect(page.remembered.mock.calls).toEqual([[ROOM, status]]);
    });

    it('admitted on a slow connection: Open is offered only once the room is stored, so a reload then still offers it', async () => {
      status = linked();
      const page = await connected();
      await page.pass(6_000);
      expect(page.heading()).toBe('Waiting for the host');
      // The status that says the host admitted it answers late, and so does the stored write.
      let answer!: (status: Record<string, unknown>) => void;
      status = new Promise(resolve => { answer = resolve; });
      const stored: string[] = [];
      let write!: () => void;
      const written = new Promise<void>(resolve => { write = resolve; });
      page.remembered.mockImplementation(async room => { await written; stored.push(room); return true; });
      await page.pass(6_000);
      expect(page.openLink()).toBeNull();
      answer({ memberId: 'm-1', title: 'Core Team' });
      await page.pass(6_000);
      // Admitted, and the write not done: no Open yet.
      expect(page.remembered).toHaveBeenCalled();
      expect(page.remembered.mock.calls[0]).toEqual([ROOM, { memberId: 'm-1', title: 'Core Team' }]);
      expect(stored).toEqual([]);
      expect(page.openLink()).toBeNull();
      expect(page.heading()).toBe('Waiting for the host');
      // Written: Open is offered, and the record (what a reload lists in Recents) holds the room by then.
      write();
      await page.pass(3_000);
      expect(page.openLink()).not.toBeNull();
      expect(stored).toContain(ROOM);
    });

    it('admitted, and keeping the room fails: no Open, it keeps waiting, and the next check keeps it and offers it', async () => {
      status = linked();
      const page = await connected();
      await page.pass(6_000);
      page.remembered.mockRejectedValue(new Error('storage failed'));
      status = { memberId: 'm-1', title: 'Core Team' };
      await page.pass(6_000);
      expect(page.remembered).toHaveBeenCalled();
      expect(page.openLink()).toBeNull();
      expect(page.heading()).toBe('Waiting for the host');
      // Storage works again: the next check keeps the room, then offers it.
      const failed = page.remembered.mock.calls.length;
      page.remembered.mockResolvedValue(true);
      await page.pass(6_000);
      expect(page.remembered.mock.calls.length).toBeGreaterThan(failed);
      expect(page.openLink()).not.toBeNull();
      expect(page.heading()).toBe('Phone linked');
    });

    it('admitted before the landing loaded again: asks nothing, and offers the room', async () => {
      status = { memberId: 'm-1' };
      const page = await connected();
      await page.pass(6_000);
      expect(page.requests()).toBe(0);
      expect(page.heading()).toBe('Already connected here');
      expect(page.openLink()).not.toBeNull();
      // Listed too (a reload while it waited for the host, then a new code scanned): Recents offers it from now on.
      expect(page.remembered.mock.calls).toEqual([[ROOM, status]]);
    });

    it('declined by the host: says so, and only then offers the way back', async () => {
      status = linked();
      const page = await connected();
      await page.pass(6_000);
      expect(page.heading()).toBe('Waiting for the host');
      expect(page.backHome()).toBeUndefined();
      status = { request: { state: 'declined' } };
      await page.pass(6_000);
      expect(page.heading()).toBe('Not connected yet');
      expect(page.el.textContent).toContain('The host declined this device.');
      expect(page.openLink()).toBeNull();
      expect(page.backHome()).toBeDefined();
      expect(page.remembered).not.toHaveBeenCalled();
    });

    it('a request the room did not take: said in the page’s words by its code, or in general words, never in the error’s English', async () => {
      status = {};
      requestError = Object.assign(new Error('Room device limit reached (internal wording).'), { code: 'room-device-limit' });
      let page = await connected();
      await page.pass(6_000);
      expect(page.heading()).toBe('Not connected yet');
      expect(page.el.textContent).toContain('This room has reached its device limit.');
      expect(page.el.textContent).not.toContain('internal wording');
      TestBed.resetTestingModule();
      vi.useRealTimers();
      // No code (the room service's own English), or a code with no string here: the general words.
      for (const error of [new Error('Your join request was declined. Wait a few minutes before asking again.'), Object.assign(new Error('Something odd.'), { code: 'odd-new-code' })]) {
        requestError = error;
        page = await connected();
        await page.pass(6_000);
        expect(page.el.textContent).toContain('This room did not take the request from this phone. Try again from your computer.');
        expect(page.el.textContent).not.toContain(error.message);
        TestBed.resetTestingModule();
        vi.useRealTimers();
      }
    });

    it('a request expiry the service stretches does not keep it checking past the request’s own ten minutes', async () => {
      status = linked(START + 24 * 60 * 60_000);
      const page = await connected();
      await page.pass(9 * 60_000);
      expect(page.heading()).toBe('Waiting for the host');
      await page.pass(90_000);
      expect(page.heading()).toBe('Not connected yet');
      expect(page.el.textContent).toContain('The request expired.');
      const checked = page.statuses();
      await page.pass(10_000);
      expect(page.statuses()).toBe(checked);
    });

    it('expired while it waits for the host: stops at the request’s own expiry, says so, and offers the way back', async () => {
      status = linked(START + 7 * 60_000);
      const page = await connected();
      await page.pass(6 * 60_000);
      expect(page.heading()).toBe('Waiting for the host');
      await page.pass(90_000);
      expect(page.heading()).toBe('Not connected yet');
      expect(page.el.textContent).toContain('The request expired.');
      expect(page.backHome()).toBeDefined();
      // And it checks no more, and lists nothing.
      const checked = page.statuses();
      await page.pass(10_000);
      expect(page.statuses()).toBe(checked);
      expect(page.remembered).not.toHaveBeenCalled();
    });
  });

  it('PhoneDialog renders a dedicated Connect your phone header with no Invite title or tabs', async () => {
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
