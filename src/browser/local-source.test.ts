import { afterEach, expect, test } from 'bun:test';
import { LocalSource } from './local-source';
import type { RoomEvents, RoomSession } from './source';

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'sessionStorage', originalStorage);
  else Reflect.deleteProperty(globalThis, 'sessionStorage');
});
function session(token?: string) {
  const values = new Map(token ? [['meshrooms:local-session', token]] : []);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
}
function fakeFetch(handler: (path: RequestInfo | URL) => Promise<Response>) {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
}

test('a late successful request cannot revive a session another request rejected', async () => {
  session('test-session');
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  fakeFetch(async path => String(path).includes('/agents')
    ? Response.json({ error: 'Expired' }, { status: 401 }) : pending);
  const source = new LocalSource();
  const late = source.agents.harnesses();
  await expect(source.agents.list()).rejects.toMatchObject({ status: 401 });
  finish(Response.json({ harnesses: [] }));
  await expect(late).rejects.toMatchObject({ status: 401 });
  expect(sessionStorage.getItem('meshrooms:local-session')).toBeNull();
});

test('an unusable one-time sign-in link asks for a fresh app link', async () => {
  session();
  fakeFetch(async () => Response.json({ error: 'Ticket expired' }, { status: 400 }));
  await expect(new LocalSource('expired-test-ticket').start()).rejects.toMatchObject({ status: 401 });
});

test('a lost sign-in response never leaves an endlessly retrying consumed ticket', async () => {
  session();
  fakeFetch(async () => { throw new TypeError('Network unavailable'); });
  await expect(new LocalSource('unconfirmed-test-ticket').start()).rejects.toMatchObject({ status: 401 });
});

test('a message deleted in an older page already loaded changes without a reload', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  const note = (text: string, at: number) => ({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'd', memberId: 'm', text, at }, signature: '' }, targets: [], receipts: [] });
  const gone = note('the secret', 1), kept = note('older', 2), newest = note('newest', 3);
  let deleted: string[] = [], changed: (() => void) | undefined;
  // Like the local API, the double answers 304 when the page already holds this exact view (If-None-Match).
  const view = (messages: unknown[], more: boolean, init?: RequestInit) => {
    const text = JSON.stringify({ roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
      status: { memberId: 'm', devices: [], connected: [], activity: {} }, messages, deleted, more, taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 } });
    const etag = `"${Bun.hash(text).toString(16)}"`;
    if (new Headers(init?.headers).get('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
    return new Response(text, { headers: { 'Content-Type': 'application/json', ETag: etag } });
  };
  fakeFetch(async (path, init?: RequestInit) => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      await new Promise<void>(resolve => { changed = resolve; });
      return Response.json({ cursor: 'c.1', events: [{ type: 'room', roomId }] });
    }
    return url.includes('before=') ? view([gone, kept], false, init) : view([newest], true, init);
  });
  let shown: any[] = [], room: RoomSession | undefined;
  const events = new Proxy({}, { get: (_, name) => name === 'ready' ? (next: RoomSession) => { room = next; } : name === 'messages' ? (next: unknown[]) => { shown = next; } : () => {} }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const opened = new LocalSource().open(roomId, 'local', events);
  await until(() => shown.length === 1);
  await room!.loadOlder();
  expect(shown.map(m => m.packet.body.text)).toEqual(['the secret', 'older', 'newest']);
  // Another device deletes it: only the newest window is read again, and it says what went from the pages before it.
  deleted = [gone.packet.body.id];
  await until(() => changed);
  changed!();
  await until(() => shown[0].retracted);
  expect(shown.map(m => m.packet.body.text)).toEqual(['', 'older', 'newest']);
  expect(JSON.stringify(shown)).not.toContain('the secret');
  opened.dispose();
});

test('LocalSource merges displaced messages on window advance, loads older-page files, and revokes Blob URLs', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  const shaOlder = 'a'.repeat(64), shaLive = 'b'.repeat(64);
  const note = (text: string, at: number, sha?: string) => ({
    packet: {
      body: {
        kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'd', memberId: 'm', text, at,
        ...(sha ? { attachments: [{ id: crypto.randomUUID(), name: `${text}.png`, type: 'image/png', size: 4, sha256: sha }] } : {}),
      },
      signature: '',
    },
    targets: [], receipts: [],
  });
  const m1 = note('m1', 1, shaOlder), m2 = note('m2', 2), m3 = note('m3', 3, shaLive), m4 = note('m4', 4), m5 = note('m5', 5);
  let windowMsgs = [m2, m3], windowMore = true, windowFiles: Record<string, { held: boolean }> = { [shaLive]: { held: true } };
  let changed: (() => void) | undefined;
  const createdUrls: string[] = [], revokedUrls: string[] = [];
  const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL;
  let seq = 0;
  URL.createObjectURL = () => { const u = `blob:test-${++seq}`; createdUrls.push(u); return u; };
  URL.revokeObjectURL = (u: string) => { revokedUrls.push(u); };
  const makeView = (messages: unknown[], more: boolean, files: Record<string, { held: boolean }>) => Response.json({
    roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
    status: { memberId: 'm', devices: [], connected: [], activity: {} },
    messages, deleted: [], more, taskOps: [], decisionOps: [], reactions: [], files, read: { at: 0 },
  });
  fakeFetch(async path => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      await new Promise<void>(resolve => { changed = resolve; });
      return Response.json({ cursor: `c.${++seq}`, events: [{ type: 'room', roomId }] });
    }
    if (url.includes('/files/') && url.endsWith('/want')) return Response.json({ ok: true });
    if (url.includes('/files/') || url.includes('/avatars/')) return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'Content-Type': 'image/png' } });
    if (url.includes('before=')) return makeView([m1], false, { [shaOlder]: { held: true } });
    return makeView(windowMsgs, windowMore, windowFiles);
  });
  let shown: any[] = [], fileView: Record<string, any> = {}, room: RoomSession | undefined;
  const events = new Proxy({}, {
    get: (_, name) => name === 'ready' ? (next: RoomSession) => { room = next; }
      : name === 'messages' ? (next: unknown[]) => { shown = next; }
      : name === 'files' ? (next: Record<string, any>) => { fileView = next; }
      : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const source = new LocalSource();
  const opened = source.open(roomId, 'local', events);
  try {
    await until(() => shown.length === 2 && !!fileView[shaLive]?.url);
    const liveUrl = fileView[shaLive].url;
    // Load older page: m1 and its older-page attachment shaOlder should appear and resolve to a Blob URL.
    await room!.loadOlder();
    await until(() => !!fileView[shaOlder]?.url);
    const olderUrl = fileView[shaOlder].url;
    expect(shown.map(m => m.packet.body.text)).toEqual(['m1', 'm2', 'm3']);
    // Sliding window advances past m2 to [m3, m4], then [m4, m5]: displaced m2 and m3 stay merged in older with zero holes!
    windowMsgs = [m3, m4];
    await until(() => changed);
    changed!(); changed = undefined;
    await until(() => shown.length === 4);
    expect(shown.map(m => m.packet.body.text)).toEqual(['m1', 'm2', 'm3', 'm4']);
    // Evict shaLive on the daemon side (held: false) while advancing window to [m4, m5]: its Blob URL must be revoked.
    windowMsgs = [m4, m5];
    windowFiles = { [shaLive]: { held: false } };
    await until(() => changed);
    changed!(); changed = undefined;
    await until(() => shown.length === 5);
    expect(shown.map(m => m.packet.body.text)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(revokedUrls).toContain(liveUrl);

    // Avatar replacement revokes the previous hash's Blob URL.
    let avatarLoads = 0;
    source.avatar(roomId, 'm', 'hash1', () => { avatarLoads++; });
    await until(() => avatarLoads === 1);
    const avatar1 = source.avatar(roomId, 'm', 'hash1', () => {})!;
    expect(avatar1).toBeTruthy();
    source.avatar(roomId, 'm', 'hash2', () => { avatarLoads++; });
    await until(() => avatarLoads === 2);
    const avatar2 = source.avatar(roomId, 'm', 'hash2', () => {})!;
    expect(revokedUrls).toContain(avatar1);

    // Disposing revokes all remaining file and room avatar Blob URLs.
    opened.dispose();
    expect(revokedUrls).toContain(olderUrl);
    expect(revokedUrls).toContain(avatar2);
  } finally {
    opened.dispose();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test('LocalSource enables hasOlder when a non-overlapping window advance sets view.more with empty older', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  const note = (text: string, at: number) => ({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'd', memberId: 'm', text, at }, signature: '' }, targets: [], receipts: [] });
  let windowMsgs = [note('first', 1)], windowMore = false, changed: (() => void) | undefined, seq = 0;
  fakeFetch(async path => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      await new Promise<void>(resolve => { changed = resolve; });
      return Response.json({ cursor: `c.${++seq}`, events: [{ type: 'room', roomId }] });
    }
    return Response.json({
      roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
      status: { memberId: 'm', devices: [], connected: [], activity: {} },
      messages: windowMsgs, deleted: [], more: windowMore, taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 },
    });
  });
  let shown: any[] = [], room: RoomSession | undefined;
  const events = new Proxy({}, {
    get: (_, name) => name === 'ready' ? (next: RoomSession) => { room = next; }
      : name === 'messages' ? (next: unknown[]) => { shown = next; } : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const opened = new LocalSource().open(roomId, 'local', events);
  try {
    await until(() => shown.length === 1);
    expect(room!.hasOlder()).toBe(false);
    // Window jumps completely past the initial message and reports more = true.
    windowMsgs = [note('after-gap', 600)];
    windowMore = true;
    await until(() => changed);
    changed!();
    await until(() => shown[0]?.packet.body.text === 'after-gap');
    expect(room!.hasOlder()).toBe(true);
  } finally {
    opened.dispose();
  }
});

test('LocalSource auto-fetches only raster images and fetches non-images on demand via requestFile (SEC-11)', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  const imgSha = '1'.repeat(64), pdfSha = '2'.repeat(64);
  const msg = {
    packet: {
      body: {
        kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'd', memberId: 'm', text: 'files', at: 1,
        attachments: [
          { id: crypto.randomUUID(), name: 'photo.png', type: 'image/png', size: 100, sha256: imgSha },
          { id: crypto.randomUUID(), name: 'spec.pdf', type: 'application/pdf', size: 500, sha256: pdfSha },
        ],
      },
      signature: '',
    },
    targets: [], receipts: [],
  };
  const wantedPaths: string[] = [];
  fakeFetch(async path => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      return new Promise(() => {});
    }
    if (url.endsWith('/want')) {
      wantedPaths.push(url);
      return Response.json({ ok: true });
    }
    return Response.json({
      roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
      status: { memberId: 'm', devices: [], connected: [], activity: {} },
      messages: [msg], deleted: [], more: false, taskOps: [], decisionOps: [], reactions: [],
      files: { [imgSha]: { held: false }, [pdfSha]: { held: false } }, read: { at: 0 },
    });
  });
  let fileView: Record<string, any> = {}, room: RoomSession | undefined;
  const events = new Proxy({}, {
    get: (_, name) => name === 'ready' ? (next: RoomSession) => { room = next; }
      : name === 'files' ? (next: Record<string, any>) => { fileView = next; } : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const opened = new LocalSource().open(roomId, 'local', events);
  try {
    await until(() => wantedPaths.some(p => p.includes(imgSha)));
    await Bun.sleep(30);
    // Only the raster image was auto-wanted; the PDF was NOT auto-fetched.
    expect(wantedPaths.some(p => p.includes(imgSha))).toBe(true);
    expect(wantedPaths.some(p => p.includes(pdfSha))).toBe(false);
    expect(fileView[pdfSha]?.transfer).toBeUndefined();
    // Clicking Download calls requestFile(pdfSha), immediately marking it waiting and posting /want.
    room!.requestFile(pdfSha);
    expect(fileView[pdfSha]?.transfer).toEqual({ state: 'waiting' });
    await until(() => wantedPaths.some(p => p.includes(pdfSha)));
  } finally {
    opened.dispose();
  }
});

test('LocalSource routes status to /status, refreshes /rooms for waiting or sync changes, and clears network notice on 304', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  let viewCalls = 0, statusCalls = 0, roomsCalls = 0, failNextView = false, seq = 0;
  let deliver: ((events: unknown[]) => void) | undefined;
  let currentActivity: Record<string, unknown> = { a1: { state: 'working', since: 1000, heartbeat: 2000, receivedAt: 2005 } };
  fakeFetch(async path => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      const batch = await new Promise<unknown[]>(resolve => { deliver = resolve; });
      return Response.json({ cursor: `c.${++seq}`, events: batch });
    }
    if (url.endsWith('/api/local/rooms')) {
      roomsCalls++;
      return Response.json({ rooms: [{ roomId, title: 'Room', state: 'joined', connected: true, syncPaused: roomsCalls === 3, unread: 0, mentions: 0, waiting: [] }] });
    }
    if (url.endsWith(`/api/local/rooms/${roomId}/status`)) {
      statusCalls++;
      return Response.json({
        roomId, title: 'Room', state: 'joined',
        status: { memberId: 'm', devices: [], connected: ['a1'], activity: currentActivity },
      });
    }
    if (url.endsWith(`/api/local/rooms/${roomId}/view`)) {
      viewCalls++;
      if (failNextView) {
        failNextView = false;
        throw new TypeError('temporary drop');
      }
      if (viewCalls > 1) return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
      return new Response(JSON.stringify({
        roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
        status: { memberId: 'm', devices: [], connected: ['a1'], activity: currentActivity },
        messages: [], deleted: [], more: false, taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 },
      }), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"v1"' } });
    }
    return Response.json({});
  });
  let latestActivity: Record<string, any> = {}, latestNetwork = '';
  const events = new Proxy({}, {
    get: (_, name) => name === 'activity' ? (next: Record<string, any>) => { latestActivity = next; }
      : name === 'network' ? (msg: string) => { latestNetwork = msg; }
      : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const source = new LocalSource();
  const stopRooms = source.watch('local', roomId, { recent: () => {}, counts: () => {} });
  const opened = source.open(roomId, 'local', events);
  try {
    await until(() => viewCalls >= 1 && roomsCalls === 1 && !!deliver);
    await Bun.sleep(160);
    const viewsBeforeStatus = viewCalls;
    // 1. Status-only event (no waitingChanged): calls /status, 0 extra /view calls, 0 extra /rooms calls.
    currentActivity = { a1: { state: 'idle', since: 3000, heartbeat: 3000, receivedAt: 3005 } };
    const push1 = deliver!; deliver = undefined;
    push1([{ type: 'status', roomId }]);
    await until(() => statusCalls === 1 && latestActivity.a1?.state === 'idle');
    await Bun.sleep(350);
    expect(viewCalls).toBe(viewsBeforeStatus);
    expect(roomsCalls).toBe(1);

    // 2. Status event with waitingChanged: refreshes /rooms, still 0 extra /view calls.
    await until(() => !!deliver);
    const push2 = deliver!; deliver = undefined;
    push2([{ type: 'status', roomId, waitingChanged: true }]);
    await until(() => statusCalls === 2 && roomsCalls === 2);
    expect(viewCalls).toBe(viewsBeforeStatus);

    await until(() => !!deliver);
    const pause = deliver!; deliver = undefined;
    pause([{ type: 'status', roomId, syncChanged: true }]);
    await until(() => source.counts()[roomId]?.syncPaused);
    expect(viewCalls).toBe(viewsBeforeStatus);

    // 3. Transient /view failure sets network notice, then subsequent 304 clears it.
    failNextView = true;
    await until(() => !!deliver);
    const push3 = deliver!; deliver = undefined;
    push3([{ type: 'room', roomId }]);
    await until(() => viewCalls === viewsBeforeStatus + 1 && latestNetwork.length > 0);
    await until(() => !!deliver);
    const push4 = deliver!; deliver = undefined;
    push4([{ type: 'room', roomId }]);
    await until(() => viewCalls === viewsBeforeStatus + 2 && latestNetwork === '');
  } finally {
    opened.dispose();
    stopRooms();
  }
});

test('a late 304 for the room view cannot clear the sign-in notice another request raised', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  let viewCalls = 0, changed: (() => void) | undefined, finish: ((value: Response) => void) | undefined;
  fakeFetch(async path => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      await new Promise<void>(resolve => { changed = resolve; });
      return Response.json({ cursor: 'c.1', events: [{ type: 'room', roomId }] });
    }
    if (url.includes('/agents')) return Response.json({ error: 'Expired' }, { status: 401 });
    if (url.endsWith(`/api/local/rooms/${roomId}/view`)) {
      if (++viewCalls === 1) {
        return new Response(JSON.stringify({ roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
          status: { memberId: 'm', devices: [], connected: [], activity: {} }, messages: [], deleted: [], more: false,
          taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 } }), { headers: { 'Content-Type': 'application/json', ETag: '"v1"' } });
      }
      return new Promise<Response>(resolve => { finish = resolve; });
    }
    return Response.json({});
  });
  const notices: { message: string; signIn?: boolean }[] = [];
  const events = new Proxy({}, {
    get: (_, name) => name === 'network' ? (message: string, signIn?: boolean) => { notices.push({ message, signIn }); } : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const source = new LocalSource();
  const opened = source.open(roomId, 'local', events);
  try {
    await until(() => viewCalls === 1 && changed);
    // A change asks for the view again: its answer (a 304) is held back while another request finds the session gone.
    changed!();
    await until(() => finish);
    await expect(source.agents.list()).rejects.toMatchObject({ status: 401 });
    await until(() => notices.at(-1)?.signIn);
    finish!(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    await Bun.sleep(50);
    expect(notices.at(-1)).toMatchObject({ signIn: true });
    expect(notices.at(-1)!.message).not.toBe('');
  } finally {
    opened.dispose();
  }
});

/** A room view server that, like the local API, answers 304 to the ETag of the view it would send. */
function etagView(roomId: string, body: () => Record<string, unknown>) {
  const sent: (string | null)[] = [];
  let changed: (() => void) | undefined;
  fakeFetch(async (path, init?: RequestInit) => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      await new Promise<void>(resolve => { changed = resolve; });
      return Response.json({ cursor: `c.${crypto.randomUUID()}`, events: [{ type: 'room', roomId }] });
    }
    if (!url.endsWith(`/api/local/rooms/${roomId}/view`)) return Response.json({});
    const text = JSON.stringify({ roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
      messages: [], deleted: [], more: false, taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 }, ...body() });
    const etag = `"${Bun.hash(text).toString(16)}"`, asked = new Headers(init?.headers).get('if-none-match');
    sent.push(asked);
    if (asked === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
    return new Response(text, { headers: { 'Content-Type': 'application/json', ETag: etag } });
  });
  return { sent, change: () => { const go = changed; changed = undefined; go?.(); }, waiting: () => !!changed };
}

test('a view read that fails partway is read in full next time, not skipped by a 304', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  const server = etagView(roomId, () => ({ status: { memberId: 'm', devices: [], connected: [], activity: {} } }));
  let boards = 0;
  const events = new Proxy({}, {
    get: (_, name) => name === 'board' ? () => { if (++boards === 1) throw new Error('the page could not show the board'); } : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const opened = new LocalSource().open(roomId, 'local', events);
  try {
    await until(() => boards === 1 && server.waiting());
    server.change();
    await until(() => server.sent.length === 2);
    await Bun.sleep(50);
    expect(server.sent[1]).toBeNull();
    expect(boards).toBe(2);
  } finally {
    opened.dispose();
  }
});

test('a 304 keeps the "still connecting" notice the last full read showed', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  let memberId: string | undefined = 'm';
  const server = etagView(roomId, () => ({ status: { ...(memberId ? { memberId } : {}), devices: [], connected: [], activity: {} } }));
  const notices: string[] = [];
  let shown = 0;
  const events = new Proxy({}, {
    get: (_, name) => name === 'network' ? (message: string) => { notices.push(message); }
      : name === 'messages' ? () => { shown++; } : () => {},
  }) as RoomEvents;
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  const opened = new LocalSource().open(roomId, 'local', events);
  try {
    await until(() => shown === 1 && server.waiting());
    // The runner lost its membership for now: the page is told the room is still connecting.
    memberId = undefined;
    server.change();
    await until(() => notices.at(-1)?.includes('still connecting') && server.waiting());
    // Nothing changed since: the next read must not take the notice away.
    server.change();
    await until(() => server.sent.length === 3);
    await Bun.sleep(50);
    expect(notices.at(-1)).toContain('still connecting');
  } finally {
    opened.dispose();
  }
});

/** A room whose /view and /status answers the test hands out itself, in any order, and whose events it delivers. */
function heldRoom(roomId: string) {
  const held: { kind: 'view' | 'status'; answer: (state: 'working' | 'idle') => void }[] = [];
  let deliver: ((events: unknown[]) => void) | undefined, seq = 0;
  const snapshot = (state: 'working' | 'idle') => ({
    memberId: 'm', devices: [], connected: [], activity: { a1: { state, since: 1000, heartbeat: 2000, receivedAt: 2005 } },
    requests: state === 'working' ? [{ id: 'r1', name: 'Sam', kind: 'person', state: 'pending' }] : [],
  });
  const view = (state: 'working' | 'idle') => Response.json({ roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
    status: snapshot(state), messages: [], deleted: [], more: false, taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 } });
  // Until the test holds answers, views (the first read, and the one the event feed's first answer asks for) are answered at once.
  let holding = false;
  fakeFetch(async path => {
    const url = String(path);
    if (url.includes('/events')) {
      if (url.includes('after=&')) return Response.json({ cursor: 'c.0', events: [] });
      const batch = await new Promise<unknown[]>(resolve => { deliver = resolve; });
      return Response.json({ cursor: `c.${++seq}`, events: batch });
    }
    if (url.endsWith(`/api/local/rooms/${roomId}/view`)) {
      if (!holding) return view('working');
      return new Promise<Response>(resolve => held.push({ kind: 'view', answer: state => resolve(view(state)) }));
    }
    if (url.endsWith(`/api/local/rooms/${roomId}/status`)) {
      return new Promise<Response>(resolve => held.push({ kind: 'status', answer: state => resolve(Response.json({ roomId, title: 'Room', state: 'joined', status: snapshot(state) })) }));
    }
    return Response.json({});
  });
  const until = async (look: () => unknown) => { for (let i = 0; i < 200 && !look(); i++) await Bun.sleep(10); expect(look()).toBeTruthy(); };
  return {
    held, until,
    /** Lets the opening reads settle, then holds every answer from here on. */
    async hold() { await Bun.sleep(300); holding = true; },
    /** Delivers one event and waits until the read it causes is being held. */
    async send(event: Record<string, unknown>) {
      await until(() => deliver);
      const go = deliver!, before = held.length; deliver = undefined;
      go([{ ...event, roomId }]);
      await until(() => held.length === before + 1);
    },
  };
}
function shownState() {
  const shown = { activity: '', requests: -1 };
  const events = new Proxy({}, {
    get: (_, name) => name === 'activity' ? (next: Record<string, any>) => { shown.activity = next.a1?.state ?? ''; }
      : name === 'status' ? (next: { requests?: unknown[] }) => { shown.requests = next.requests?.length ?? 0; }
      : () => {},
  }) as RoomEvents;
  return { shown, events };
}

test('two status reads answered in reverse order leave the newer one shown', async () => {
  session('test-session');
  const roomId = crypto.randomUUID(), room = heldRoom(roomId), { shown, events } = shownState();
  const opened = new LocalSource().open(roomId, 'local', events);
  try {
    await room.until(() => shown.activity === 'working');
    await room.hold();
    await room.send({ type: 'status' });
    await room.send({ type: 'status' });
    const [older, newer] = room.held;
    newer.answer('idle');
    await room.until(() => shown.activity === 'idle');
    older.answer('working');
    await Bun.sleep(50);
    expect(shown).toEqual({ activity: 'idle', requests: 0 });
  } finally {
    opened.dispose();
  }
});

test('an older view answer cannot undo a newer status, nor an older status a newer view', async () => {
  session('test-session');
  for (const [first, second] of [['view', 'status'], ['status', 'view']] as const) {
    const roomId = crypto.randomUUID(), room = heldRoom(roomId), { shown, events } = shownState();
    const opened = new LocalSource().open(roomId, 'local', events);
    try {
      await room.until(() => shown.activity === 'working');
      await room.hold();
      await room.send({ type: first === 'view' ? 'room' : 'status' });
      await room.send({ type: second === 'view' ? 'room' : 'status' });
      const [older, newer] = room.held;
      expect([older.kind, newer.kind]).toEqual([first, second]);
      newer.answer('idle');
      await room.until(() => shown.activity === 'idle');
      older.answer('working');
      await Bun.sleep(50);
      expect({ order: `${first} then ${second}`, ...shown }).toEqual({ order: `${first} then ${second}`, activity: 'idle', requests: 0 });
    } finally {
      opened.dispose();
    }
  }
});

test('takeNewHost on the local page asks the person device (take-new-host) and passes its answer on: taken, a known reason, or failed', async () => {
  session('test-session');
  const roomId = crypto.randomUUID();
  const view = () => Response.json({ roomId, origin: 'http://127.0.0.1', title: 'Room', state: 'joined', memberId: 'm',
    status: { memberId: 'm', devices: [], connected: [], activity: {} }, messages: [], deleted: [], more: false, taskOps: [], decisionOps: [], reactions: [], files: {}, read: { at: 0 } });
  const asked: unknown[] = [];
  let answer: () => Response = () => Response.json({ ok: true, hostFingerprint: 'cd34'.repeat(8) });
  fakeFetch(async (path, init?: RequestInit) => {
    const url = String(path);
    if (url.endsWith(`/api/local/rooms/${roomId}/take-new-host`)) {
      expect(init?.method).toBe('POST');
      asked.push(JSON.parse(String(init?.body)));
      return answer();
    }
    if (url.includes('/events')) return Response.json({ cursor: 'c.0', events: [] });
    return view();
  });
  let room: RoomSession | undefined;
  const events = new Proxy({}, { get: (_, name) => name === 'ready' ? (next: RoomSession) => { room = next; } : () => {} }) as RoomEvents;
  const opened = new LocalSource().open(roomId, 'local', events);
  for (let i = 0; i < 200 && !room; i++) await Bun.sleep(10);
  expect(await room!.takeNewHost!('CD34 cd34 CD34 cd34 CD34 cd34 CD34 cd34')).toEqual({ ok: true, hostFingerprint: 'cd34'.repeat(8) });
  expect(asked).toEqual([{ fingerprint: 'CD34 cd34 CD34 cd34 CD34 cd34 CD34 cd34' }]);
  for (const code of ['not-held', 'no-link', 'link-expired', 'fingerprint-mismatch', 'already-used'] as const) {
    answer = () => Response.json({ ok: false, code });
    expect(await room!.takeNewHost!('cd34'.repeat(8))).toEqual({ ok: false, code });
  }
  answer = () => Response.json({ ok: false, code: 'something-else', message: 'Nothing was changed.' });
  expect(await room!.takeNewHost!('cd34'.repeat(8))).toEqual({ ok: false, code: 'failed', message: 'Nothing was changed.' });
  answer = () => Response.json({ error: 'Meshrooms could not complete this request.' }, { status: 500 });
  expect(await room!.takeNewHost!('cd34'.repeat(8))).toEqual({ ok: false, code: 'failed' });
  opened.dispose();
});
