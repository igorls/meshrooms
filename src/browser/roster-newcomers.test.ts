// What new members can see of a room's past (roster-newcomers.ts): the setting's three choices in the host-signed
// roster, the earlier history the host shares with one member, who is served what, and what the page is told.
import { describe, expect, test } from 'bun:test';
import { mayServeMessage } from './history-sync';
import { rosterServeRule } from './history-roster';
import { earlierGiver, earlierState } from './history-earlier';
import type { RoomStatus } from './protocol';
import type { MemberJoin, SignedRoster } from './relay-crypto';
import { newcomerFields, newcomerMode, newcomersView, newlyShared, seesEarlier, withEarlier } from './roster-newcomers';
import { receiveTasks, receiveViewer, stateFor, type HeldState } from './state-boundary';
import type { TaskBody, TaskPacket } from './board';

// The host H and B were there first; N joined at 1000 and M at 2000.
const roomId = crypto.randomUUID();
const [H, B, N, M] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const dev = (m: string) => m.slice(0, 8).padEnd(64, '0');
const joins: Record<string, number> = { [H]: 100, [B]: 100, [N]: 1000, [M]: 2000 };
type Extra = Partial<SignedRoster['body']>;
const roster = (extra: Extra = {}, shared: Record<string, true> = {}, left: string[] = []): SignedRoster => ({
  body: {
    v: 1, room: roomId, version: 3, prev: '', at: 5000, host: dev(H),
    devices: [H, B, N, M].filter(m => !left.includes(m)).map(m => ({ id: dev(m), memberId: m, sign: 'k', enc: 'e', encVersion: 1, encSig: 's', role: 'human', admittedAt: joins[m]! })),
    removed: [], memberJoins: [H, B, N, M].map(m => ({ id: m, at: joins[m]!, ...(left.includes(m) ? { left: { version: 3, at: 4000 } } : {}), ...(shared[m] ? { history: true } : {}) })), ...extra,
  },
  signature: 'sig',
} as unknown as SignedRoster);
const status = (): RoomStatus => ({
  roomId, title: 'r', epoch: 'e', hostOnline: true, deviceId: dev(H), memberId: H, ownerId: H,
  members: [H, B, N, M].map(id => ({ id, name: id.slice(0, 4), role: 'human', joinedAt: joins[id]! })),
  devices: [H, B, N, M].map(m => ({ id: dev(m), publicKey: 'k', label: 'd', memberId: m })),
} as RoomStatus);
/** Written by B at 500, before N joined, for the members then; `replicated`: H has it from another device's copy. */
const early = { packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: dev(B), memberId: B, text: 'before', at: 500, seq: 1, visibility: 'members', audienceUntil: 100, audienceRoster: 1 }, signature: 's' },
  receivedAt: 500, replicated: true } as unknown as HeldState['messages'][number];
const task: TaskPacket = { signature: 's', body: { kind: 'task', roomId, id: crypto.randomUUID(), deviceId: dev(B), memberId: B, at: 500, taskId: crypto.randomUUID(), revision: 1, title: 'T', notes: '', status: 'todo', assigneeId: null,
  visibility: 'members', audienceUntil: 100, audienceRoster: 1 } as TaskBody };
const held: HeldState = { messages: [early], tasks: [task], decisions: [], reactions: [], retractions: [], curation: [] };
const served = (to: string, r: SignedRoster) => mayServeMessage(early, dev(to), status(), H, r, { selfDeviceId: dev(H), rosterRule: rosterServeRule });

describe('the setting', () => {
  test('its three choices, each stamped when turned on and carried unchanged while it stays', () => {
    expect(newcomerMode(undefined)).toBe('after');
    expect(newcomerFields(undefined, 'after', 50)).toEqual({});
    const since = roster(newcomerFields(roster(), 'since', 50));
    expect([newcomerMode(since), since.body.historySince]).toEqual(['since', 50]);
    expect(newcomerFields(since, 'since', 90)).toEqual({ historyForNewcomers: true, historySince: 50 });
    const all = roster(newcomerFields(since, 'all', 120));
    expect([newcomerMode(all), all.body.newcomersSeeAll, all.body.historyForNewcomers]).toEqual(['all', 120, undefined]);
    expect(newcomerFields(all, 'all', 200)).toEqual({ newcomersSeeAll: 120 });
    expect(newcomerFields(all, 'since', 200)).toEqual({ historyForNewcomers: true, historySince: 200 });
    // A room that turned it on before the time was recorded: none is made up.
    expect(newcomerFields(roster({ historyForNewcomers: true }), 'since', 200)).toEqual({ historyForNewcomers: true });
  });

  test('"everything" by itself serves nobody anything: only a member it was shared with', () => {
    const all = roster({ newcomersSeeAll: 3000 });
    expect([B, N, M].map(m => served(m, all))).toEqual([true, false, false]);
    expect(stateFor(held, dev(N), status(), H, all, { selfDeviceId: dev(H) }).tasks).toEqual([]);
  });
});

describe('the earlier history, given to a member as it joins', () => {
  test('that member is served all of it, the copies a device holds from others included; the others are not', () => {
    const shared = roster({}, { [N]: true });
    expect([N, M].map(m => served(m, shared))).toEqual([true, false]);
    expect([N, M].map(m => stateFor(held, dev(m), status(), H, shared, { selfDeviceId: dev(H) }).tasks.length)).toEqual([1, 0]);
    // On the member's own device: kept when it joined with it, dropped otherwise.
    const receives = (r: SignedRoster) => receiveTasks(receiveViewer(dev(N), dev(H), status(), r), [task]).length;
    expect([receives(roster()), receives(shared)]).toEqual([0, 1]);
  });

  test('a member that left, or came back, is served nothing by it', () => {
    expect(seesEarlier(roster({}, { [N]: true }, [N]), N)).toBe(false);
    const back: MemberJoin[] = [{ id: N, at: 4500 }];
    expect(withEarlier(roster({}, { [N]: true }, [N]), back, new Set())).toEqual([{ id: N, at: 4500 }]);
  });

  test('only the roster that adds a member gives it, and nothing changes it after', () => {
    const joinsOf = (...ids: string[]) => ids.map(id => ({ id, at: joins[id]! }));
    const before = roster({ memberJoins: joinsOf(H, B) });
    const next = withEarlier(before, joinsOf(H, B, N, M), new Set([N]));
    expect(next.filter(j => j.history).map(j => j.id)).toEqual([N]);
    // Let in without it: never given it later, though an admission of theirs (another device's) carries the tick.
    const after = withEarlier(roster({ memberJoins: next }), joinsOf(H, B, N, M), new Set([B, M]));
    expect(after.filter(j => j.history).map(j => j.id)).toEqual([N]);
    // One who left keeps the record, so the room is still told of it; nobody who left is given it.
    const left = { version: 3, at: 4000 };
    expect(withEarlier(roster({ memberJoins: next }), [{ id: N, at: 1000, left }, { id: M, at: 2000, left }], new Set([M]))).toEqual([{ id: N, at: 1000, left, history: true }, { id: M, at: 2000, left }]);
    // Coming back is joining anew: with it only if let in with it this time.
    const gone = roster({ memberJoins: [{ id: N, at: 1000, left, history: true }, { id: M, at: 2000, left }] });
    expect(withEarlier(gone, [{ id: N, at: 6000 }, { id: M, at: 6001 }], new Set([M]))).toEqual([{ id: N, at: 6000 }, { id: M, at: 6001, history: true }]);
  });

  test('who a roster newly lets in with it', () => {
    const before = roster({ memberJoins: [H, B].map(id => ({ id, at: joins[id]! })) }), after = roster({}, { [N]: true });
    expect([...newlyShared(before, after)]).toEqual([N]);
    expect([...newlyShared(after, after)]).toEqual([]);
  });

  test('the page is told the setting and who joined with it', () => {
    expect(newcomersView(undefined)).toBeUndefined();
    expect(newcomersView(roster())).toEqual({ mode: 'after' });
    expect(newcomersView(roster({ newcomersSeeAll: 2500 }, { [N]: true }))).toEqual({ mode: 'all', since: 2500, shared: [{ id: N, at: 1000 }] });
    // One who left stays in what the room is told.
    expect(newcomersView(roster({}, { [N]: true }, [N, M]))).toEqual({ mode: 'after', shared: [{ id: N, at: 1000 }] });
  });
});

describe('what a newcomer is told about earlier messages', () => {
  const gaps = (from: number) => new Map([[dev(B), [[from, from + 3]]]]) as never;
  const from = (memberId: string, at = 1500) => ({ packet: { body: { memberId, at } } });
  const none = new Map() as never;
  const state = (r: SignedRoster | undefined, more: Partial<Parameters<typeof earlierState>[0]> = {}) =>
    earlierState({ roster: r, deviceId: dev(N), messages: [H, B].map(m => from(m)), gapsByDevice: gaps(1), busy: false, ...more });
  test('not shared, on their way, waiting for someone who has them, or nothing to say', () => {
    expect(state(roster())).toBe('unshared');
    const shared = roster({}, { [N]: true });
    expect(state(shared, { busy: true })).toBe('getting');
    expect(state(shared)).toBe('waiting');
    expect(state(shared, { fetched: 1000 })).toBeUndefined();
    // What an earlier membership was handed over is not this one's.
    expect(state(shared, { fetched: 400 })).toBe('waiting');
    // Just let in, with nothing here yet: that says so too, or an empty conversation would be all there is to see.
    const empty = { messages: [], gapsByDevice: none };
    expect([state(shared, { ...empty, busy: true }), state(shared, empty), state(shared, { ...empty, fetched: 1000 }), state(roster(), empty)]).toEqual(['getting', 'waiting', undefined, 'unshared']);
    // Nothing missing from the start, a gap in the middle (which has its own note), no roster, or a full window.
    expect(state(roster(), { gapsByDevice: none })).toBeUndefined();
    expect(state(roster(), { gapsByDevice: gaps(7) })).toBeUndefined();
    expect(state(undefined)).toBeUndefined();
    expect(state(roster(), { messages: Array(5000).fill(from(H)) })).toBeUndefined();
  });
  test('someone who was there before and has written nothing since: said, except where the room is open since some time and that came', () => {
    const quiet = { messages: [from(N), from(H)], gapsByDevice: none };
    expect(state(roster(), quiet)).toBe('unshared');
    expect(state(roster({ newcomersSeeAll: 900 } as Extra), quiet)).toBe('unshared');
    const since = roster({ historyForNewcomers: true, historySince: 900 } as Extra);
    // Nothing is said while what was sent since then may still come.
    expect(state(since, quiet)).toBeUndefined();
    expect(state(since, { ...quiet, fetched: 1000 })).toBe('unshared');
    expect(state(since, { messages: [from(N), from(H, 950)], gapsByDevice: none, fetched: 1000 })).toBeUndefined();
    expect(state(since)).toBe('unshared');
  });
  test('never the host or the room’s first members', () => {
    expect([H, B].map(m => state(roster(), { deviceId: dev(m) }))).toEqual([undefined, undefined]);
  });
  test('settled only by a device whose member was there before, or was given them too', () => {
    const shared = roster({}, { [N]: true });
    expect(earlierGiver(shared, dev(N), dev(H))).toBe(1000);
    expect(earlierGiver(shared, dev(N), dev(M))).toBeUndefined();
    expect(earlierGiver(roster({}, { [N]: true, [M]: true }), dev(N), dev(M))).toBe(1000);
    expect([H, M].map(m => earlierGiver(roster(), dev(N), dev(m)))).toEqual([1000, undefined]);
  });
});
