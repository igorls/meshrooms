import { TestBed } from '@angular/core/testing';
import { provideTranslation } from '@angular-translation-service/core';
import { ADD_TRIES_KEY } from '@domain/browser/desktop-join';
import { addLink, encodeSecret, roomSecret } from '@domain/browser/pairing';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { ADD_MISSES, ADD_TRIES_AT, DesktopRoomAdd } from './desktop-room-add';

const ROOM = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'd'.repeat(64);
const KEY = new Uint8Array(32).map((_, i) => i + 1);
const AT = 1_764_460_800_000;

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
  const notFound = () => Promise.reject(Object.assign(new Error('not asked yet'), { code: 'not_found' }));
  /**
   * Runs an add to its end, the waits between its tries passing at once. The link goes out once the add's keys are made
   * (WebCrypto, outside the fake clock): only then do its waits start.
   */
  async function finish<T>(running: Promise<T>, links = 1) {
    await vi.waitFor(() => expect(opened.length).toBe(links));
    await vi.advanceTimersByTimeAsync(ADD_TRIES_AT.at(-1)! + 1_000);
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
    const { add, command } = setup(async () => (++tries < 3 ? notFound() : { roomId: ROOM, admitted: true }));
    const running = add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT);
    expect(add.adding()).toBe(ROOM);
    expect(await finish(running)).toEqual({ kind: 'added' });
    expect(add.adding()).toBeNull();
    const at = String(AT);
    expect(opened).toEqual([await addLink({ origin: location.origin, room: ROOM, device: DEVICE, at, key: KEY })]);
    const secret = encodeSecret(await roomSecret(KEY, ROOM, at));
    expect(command.mock.calls).toEqual([0, 1, 2].map(() => [ROOM, 'link', { pairing: secret }]));
  });

  it('says when the host approves devices, and asks nothing more there while the request waits for them', async () => {
    const host = setup(async () => ({ roomId: ROOM, admitted: false }));
    expect(await finish(host.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT))).toEqual({ kind: 'host' });
    // Pressed again: no new link (its request would only miss), and no try.
    expect(await host.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT + 1)).toEqual({ kind: 'host' });
    expect(opened.length).toBe(1);
    expect(host.command).toHaveBeenCalledTimes(1);
  });

  it('spends at most four misses per room however often it is pressed, in any page, leaving the rest to pairing', async () => {
    const silent = setup(notFound);
    const press = (at: number) => silent.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, at);
    expect(await finish(press(AT))).toEqual({ kind: 'no-answer' });
    expect(silent.command).toHaveBeenCalledTimes(ADD_TRIES_AT.length);
    expect([ADD_TRIES_AT.length, ADD_MISSES]).toEqual([3, 4]);
    // A reload (a new page, here a new injector) still knows: the second press has one miss left, the latest try.
    TestBed.resetTestingModule();
    const again = setup(notFound);
    expect(await finish(again.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT + 1), 2)).toEqual({ kind: 'no-answer' });
    expect(again.command).toHaveBeenCalledTimes(1);
    // A third sends nothing at all.
    expect(await again.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT + 2)).toEqual({ kind: 'rate-limited' });
    expect(opened.length).toBe(2);
    expect(again.command).toHaveBeenCalledTimes(1);
    // Another room has its own budget.
    expect(await finish(again.add.add('22222222-2222-4222-8222-222222222222', { device: DEVICE, key: encodeSecret(KEY) }, AT), 3)).toEqual({ kind: 'no-answer' });
    expect(again.command).toHaveBeenCalledTimes(1 + ADD_TRIES_AT.length);
  });

  it('stops at the room service limit and on other errors, and runs one add at a time', async () => {
    const limited = setup(async () => Promise.reject(Object.assign(new Error('slow down'), { code: 'rate_limited' })));
    const first = limited.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT);
    expect(await limited.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT)).toBeUndefined();
    expect(await finish(first)).toEqual({ kind: 'rate-limited' });
    expect(limited.command).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();
    const broken = setup(async () => Promise.reject(Object.assign(new Error('Only people can confirm devices.'), { code: 'forbidden' })));
    const outcome = await finish(broken.add.add(ROOM, { device: DEVICE, key: encodeSecret(KEY) }, AT), 2);
    expect(outcome?.kind).toBe('failed');
    expect(broken.command).toHaveBeenCalledTimes(1);
  });
});
