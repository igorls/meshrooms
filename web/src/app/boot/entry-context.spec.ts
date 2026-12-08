import { forgetRoomLink } from '../state/prefs/room-link-pref';
import { STORAGE_KEYS } from '../state/prefs/storage-names';
import { REFUSED_PIN, linkProofOf, resolveEntryContext } from './entry-context';

/** A tab's sessionStorage, kept across the boots of one test as a reload keeps it. */
function tabStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    clear: () => items.clear(),
    getItem: (key: string) => items.get(key) ?? null,
    key: (index: number) => [...items.keys()][index] ?? null,
    removeItem: (key: string) => { items.delete(key); },
    setItem: (key: string, value: string) => { items.set(key, value); },
  };
}

function boot(href: string, sessionStorage?: Storage) {
  const replaced: string[] = [];
  const win = {
    location: { href },
    history: { state: null, replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url) },
    navigator: { languages: ['en'], language: 'en' },
    ...(sessionStorage ? { sessionStorage } : {}),
  } as unknown as Window;
  return { entry: resolveEntryContext(document, win), replaced };
}

describe('resolveEntryContext: the BentoKit Account return', () => {
  it('takes the sign-in state and code, and clears them from the address bar', () => {
    const { entry, replaced } = boot('https://meshrooms.example/rooms#account-state=abc&account-code=xyz');
    expect(entry.accountCallback).toEqual({ state: 'abc', code: 'xyz' });
    expect(replaced).toEqual(['/rooms']);
  });

  it('takes an error the identity service sent back', () => {
    const { entry, replaced } = boot('https://meshrooms.example/rooms#account-error=access_denied');
    expect(entry.accountCallback).toEqual({ error: 'access_denied' });
    expect(replaced).toEqual(['/rooms']);
  });

  it('treats half a return as an invalid one', () => {
    expect(boot('https://meshrooms.example/rooms#account-state=abc').entry.accountCallback).toEqual({ error: 'invalid_request' });
  });

  it('has none on an ordinary load', () => {
    const { entry, replaced } = boot('https://meshrooms.example/rooms');
    expect(entry.accountCallback).toBeNull();
    expect(replaced).toEqual([]);
  });
});

describe('resolveEntryContext: the room link secret and host pin', () => {
  const room = '11111111-2222-4333-8444-555555555555';
  const key = 'A'.repeat(43), pin = 'ab'.repeat(16);

  it('takes the secret and the pin of a room link, and clears both from the address bar', () => {
    const { entry, replaced } = boot(`https://meshrooms.example/r/${room}#k=${key}&h=${pin}`);
    expect(entry.joinKeys).toEqual({ [room]: key });
    expect(entry.hostPins).toEqual({ [room]: pin });
    expect(replaced).toEqual([`/r/${room}`]);
  });

  it('refuses a link that names its pin or its secret twice, whichever comes first', () => {
    for (const fragment of [`k=${key}&h=${pin}&h=${'cd'.repeat(16)}`, `h=${'cd'.repeat(16)}&k=${key}&h=${pin}`, `k=${key}&k=${'B'.repeat(43)}`]) {
      const { entry } = boot(`https://meshrooms.example/r/${room}#${fragment}`);
      expect(entry.joinKeys).toEqual({});
      expect(entry.hostPins).toEqual({ [room]: REFUSED_PIN });
    }
  });

  it('refuses a pin or a secret in a shape no link carries: cut short, in capitals, or too long', () => {
    for (const fragment of [`k=${key}&h=${pin.slice(0, 8)}`, `k=${key}&h=${pin.slice(0, 16)}`, `k=${key}&h=${pin.toUpperCase()}`, `h=${'a'.repeat(65)}`, `k=${key.slice(1)}&h=${pin}`]) {
      const { entry, replaced } = boot(`https://meshrooms.example/r/${room}#${fragment}`);
      expect(entry.joinKeys).toEqual({});
      expect(entry.hostPins).toEqual({ [room]: REFUSED_PIN });
      expect(replaced).toEqual([`/r/${room}`]);
    }
  });

  it('keeps them for this tab, so a reload before joining still has them, until the room forgets them', () => {
    const storage = tabStorage();
    boot(`https://meshrooms.example/r/${room}#k=${key}&h=${pin}`, storage);
    const { entry, replaced } = boot(`https://meshrooms.example/r/${room}`, storage);
    expect(entry.joinKeys).toEqual({ [room]: key });
    expect(entry.hostPins).toEqual({ [room]: pin });
    expect(linkProofOf(entry, room)).toEqual({ key, pin });
    expect(replaced).toEqual([]);
    // Only for that room's page.
    expect(boot('https://meshrooms.example/rooms', storage).entry.joinKeys).toEqual({});
    expect(boot('https://meshrooms.example/r/22222222-2222-4333-8444-555555555555', storage).entry.joinKeys).toEqual({});
    forgetRoomLink(room, storage);
    const after = boot(`https://meshrooms.example/r/${room}`, storage).entry;
    expect(after.joinKeys).toEqual({});
    expect(after.hostPins).toEqual({});
  });

  it('keeps a refusal across a reload, and a whole link opened later replaces it', () => {
    const storage = tabStorage();
    boot(`https://meshrooms.example/r/${room}#k=${key}&h=${pin}&h=${pin}`, storage);
    expect(boot(`https://meshrooms.example/r/${room}`, storage).entry.hostPins).toEqual({ [room]: REFUSED_PIN });
    boot(`https://meshrooms.example/r/${room}#k=${key}&h=${pin}`, storage);
    expect(boot(`https://meshrooms.example/r/${room}`, storage).entry).toMatchObject({ joinKeys: { [room]: key }, hostPins: { [room]: pin } });
  });

  it('counts a pin as fresh only on the load that opened its link: not on a reload, and never a refused one', () => {
    const storage = tabStorage();
    expect(boot(`https://meshrooms.example/r/${room}#k=${key}&h=${pin}`, storage).entry.freshPins).toEqual({ [room]: pin });
    const reload = boot(`https://meshrooms.example/r/${room}`, storage).entry;
    expect(reload.hostPins).toEqual({ [room]: pin });
    expect(reload.freshPins).toEqual({});
    expect(boot(`https://meshrooms.example/r/${room}#k=${key}&h=${pin}&h=${pin}`, tabStorage()).entry.freshPins).toEqual({});
    expect(boot(`https://meshrooms.example/r/${room}#k=${key}`, tabStorage()).entry.freshPins).toEqual({});
  });

  it('takes nothing kept in another shape', () => {
    const storage = tabStorage();
    storage.setItem(STORAGE_KEYS.roomLink, JSON.stringify({ [room]: { k: 'short', h: pin.slice(0, 16) } }));
    const { entry } = boot(`https://meshrooms.example/r/${room}`, storage);
    expect(entry.joinKeys).toEqual({});
    expect(entry.hostPins).toEqual({});
    storage.setItem(STORAGE_KEYS.roomLink, 'not json');
    expect(boot(`https://meshrooms.example/r/${room}`, storage).entry.joinKeys).toEqual({});
  });
});
