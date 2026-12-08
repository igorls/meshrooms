import { TestBed } from '@angular/core/testing';
import { provideTranslation } from '@angular-translation-service/core';
import { ADD_TRIES_KEY } from '@domain/browser/desktop-join';
import { addLink, encodeSecret, pairBindKey, roomSecret } from '@domain/browser/pairing';
import { deviceId } from '@domain/browser/protocol';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { ADD_MISSES, ADD_TRIES_AT, DesktopRoomAdd } from './desktop-room-add';

const ROOM = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'd'.repeat(64);
const KEY = new Uint8Array(32).map((_, i) => i + 1);
const AT = 1_764_460_800_000;
const APP_KEY = btoa('k'.repeat(65));
const SYNC = { device: DEVICE, key: encodeSecret(KEY), app: APP_KEY };

describe('DesktopRoomAdd', () => {
  let opened: string[];

  function setup(link: (roomId: string, action: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>) {
    const command = vi.fn(link);
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'browser', command, events: () => () => {} } as unknown as DataPlane },
        DesktopRoomAdd,
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    return { add: TestBed.inject(DesktopRoomAdd), command };
  }
  const notFound = () => Promise.reject(Object.assign(new Error('not asked yet'), { code: 'pairing-not-found' }));
  /**
   * Runs an add to its end, the waits between its tries passing at once. The link goes out once the add's keys are made
   * (WebCrypto, outside the fake clock): only then do its waits start. The fake clock moves a second at a time with
   * change detection after each tick, as the app's scheduler would run it: a wait ends in an effect on the one-second
   * clock, which nothing else runs here.
   */
  async function finish<T>(running: Promise<T>, links = 1) {
    await vi.waitFor(() => expect(opened.length).toBe(links));
    for (let passed = 0; passed <= ADD_TRIES_AT.at(-1)!; passed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      TestBed.tick();
    }
    return running;
  }

  beforeEach(() => {
    document.defaultView!.localStorage.removeItem(ADD_TRIES_KEY);
    opened = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened.push(this.href);
    });
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    document.defaultView!.localStorage.removeItem(ADD_TRIES_KEY);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends the app a signed add link, then links its request with the room secret of that add', async () => {
    let tries = 0;
    const app = 'a'.repeat(64);
    const { add, command } = setup(async () => (++tries < 3 ? notFound() : { roomId: ROOM, admitted: true, linked: { id: app } }));
    const running = add.add(ROOM, SYNC, AT);
    expect(add.adding()).toBe(ROOM);
    // Linked, with the app's device (the one whose proof was checked), which the room page follows until its roster lists it.
    expect(await finish(running)).toEqual({ kind: 'added', device: app });
    expect(add.adding()).toBeNull();
    const at = String(AT);
    expect(opened).toEqual([await addLink({ origin: location.origin, room: ROOM, device: DEVICE, at, key: KEY })]);
    const secret = encodeSecret(await roomSecret(KEY, ROOM, at));
    // With the key the app's proof binds its key with, which the page keeps (source.ts strips it before sending).
    const bindKey = await pairBindKey(KEY, ROOM);
    expect(command.mock.calls).toEqual([0, 1, 2].map(() => [ROOM, 'link', { pairing: secret, bindKey, expectKey: APP_KEY }]));
  });

  it('links only for the app key this browser pinned when it paired', async () => {
    const app = 'a'.repeat(64);
    const pinned = setup(async () => ({ roomId: ROOM, admitted: true, linked: { id: app, publicKey: APP_KEY } }));
    expect(await finish(pinned.add.add(ROOM, SYNC, AT))).toEqual({ kind: 'added', device: app });
    // The room engine holds the linked device to that key (phone-pairing.ts verifiedPhoneLink).
    expect(pinned.command.mock.calls[0]![2]).toEqual({ pairing: encodeSecret(await roomSecret(KEY, ROOM, String(AT))), bindKey: await pairBindKey(KEY, ROOM), expectKey: APP_KEY });
  });

  it('says when the host approves devices, and asks nothing more there while the request waits for them', async () => {
    const host = setup(async () => ({ roomId: ROOM, admitted: false }));
    // Waiting for the host, following the pinned key's device (the one the engine checked the proof of).
    const app = await deviceId(APP_KEY);
    expect(await finish(host.add.add(ROOM, SYNC, AT))).toEqual({ kind: 'host', device: app });
    // Pressed again: no new link (its request would only miss), and no try.
    expect(await host.add.add(ROOM, SYNC, AT + 1)).toEqual({ kind: 'host', device: app });
    expect(opened.length).toBe(1);
    expect(host.command).toHaveBeenCalledTimes(1);
  });

  it('takes no answer but admitted, with the linked device, for an add: anything else waits for the host', async () => {
    for (const answer of [{ roomId: ROOM }, { roomId: ROOM, admitted: 'yes', linked: { id: 'a'.repeat(64) } }, { roomId: ROOM, admitted: true }, { roomId: ROOM, admitted: true, linked: { id: 7 } }]) {
      document.defaultView!.localStorage.removeItem(ADD_TRIES_KEY);
      opened = [];
      TestBed.resetTestingModule();
      const waiting = setup(async () => answer);
      // Never an id the answer names: the pinned key's.
      expect(await finish(waiting.add.add(ROOM, SYNC, AT))).toEqual({ kind: 'host', device: await deviceId(APP_KEY) });
    }
  });

  it('spends at most four misses per room however often it is pressed, in any page, leaving the rest to pairing', async () => {
    const silent = setup(notFound);
    const press = (at: number) => silent.add.add(ROOM, SYNC, at);
    expect(await finish(press(AT))).toEqual({ kind: 'no-answer' });
    expect(silent.command).toHaveBeenCalledTimes(ADD_TRIES_AT.length);
    expect([ADD_TRIES_AT.length, ADD_MISSES]).toEqual([3, 4]);
    // A reload (a new page, here a new injector) still knows: the second press has one miss left, the latest try.
    TestBed.resetTestingModule();
    const again = setup(notFound);
    expect(await finish(again.add.add(ROOM, SYNC, AT + 1), 2)).toEqual({ kind: 'no-answer' });
    expect(again.command).toHaveBeenCalledTimes(1);
    // A third sends nothing at all.
    expect(await again.add.add(ROOM, SYNC, AT + 2)).toEqual({ kind: 'rate-limited' });
    expect(opened.length).toBe(2);
    expect(again.command).toHaveBeenCalledTimes(1);
    // Another room has its own budget.
    expect(await finish(again.add.add('22222222-2222-4222-8222-222222222222', SYNC, AT), 3)).toEqual({ kind: 'no-answer' });
    expect(again.command).toHaveBeenCalledTimes(1 + ADD_TRIES_AT.length);
  });

  it('stops at the room service limit and on other errors, and runs one add at a time', async () => {
    const limited = setup(async () => Promise.reject(Object.assign(new Error('slow down'), { code: 'too-many-link-failures' })));
    const first = limited.add.add(ROOM, SYNC, AT);
    expect(await limited.add.add(ROOM, SYNC, AT)).toBeUndefined();
    expect(await finish(first)).toEqual({ kind: 'rate-limited' });
    expect(limited.command).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();
    const broken = setup(async () => Promise.reject(Object.assign(new Error('Only people can confirm devices.'), { code: 'forbidden' })));
    const outcome = await finish(broken.add.add(ROOM, SYNC, AT), 2);
    expect(outcome?.kind).toBe('failed');
    expect(broken.command).toHaveBeenCalledTimes(1);
  });
});
