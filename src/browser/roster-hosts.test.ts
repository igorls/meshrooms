// When the room went to another person (roster-hosts.ts), by the host-signed rosters a device keeps: who is named, what is
// no change of person, and what a member who joined later is told.
import { describe, expect, test } from 'bun:test';
import type { MemberJoin, SignedRoster } from './relay-crypto';
import { hostHandovers } from './roster-hosts';
import { trimRosterHistoryPreservingHandoffs } from './roster-trust';

const roomId = crypto.randomUUID();
const [A, B, C] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const dev = (m: string, n = 0) => `${m.slice(0, 8)}${String(n)}`.padEnd(64, '0');
/** Version `version`, signed at `version * 100`, hosted by `host`, a device of A, B or C (each has two). */
const roster = (version: number, host: string, memberJoins?: MemberJoin[]): SignedRoster => ({
  body: {
    v: 1, room: roomId, version, prev: '', at: version * 100, host, removed: [], ...(memberJoins ? { memberJoins } : {}),
    devices: [A, B, C].flatMap(m => [0, 1].map(n => ({ id: dev(m, n), memberId: m, sign: 'k', enc: 'e', encVersion: 1, encSig: 's', role: 'human' }))),
  },
  signature: `sig-${String(version)}`,
} as unknown as SignedRoster);
const join = (id: string, at: number, history = false): MemberJoin => ({ id, at, ...(history ? { history: true } : {}) } as MemberJoin);

describe('hostHandovers', () => {
  test('names who handed the room to whom, when, and each change by its own version', () => {
    const chain = [roster(1, dev(A)), roster(2, dev(A)), roster(3, dev(B)), roster(4, dev(B)), roster(5, dev(A))];
    expect(hostHandovers(chain, chain.at(-1), B)).toEqual([
      { id: 'host:3', at: 300, from: A, to: B },
      { id: 'host:5', at: 500, from: B, to: A },
    ]);
    // The verified roster ends the list, whether or not it was kept with the others yet, and nothing after it counts.
    expect(hostHandovers(chain.slice(0, 2), chain[2], B)).toEqual([{ id: 'host:3', at: 300, from: A, to: B }]);
    expect(hostHandovers(chain, chain[2], B)).toEqual([{ id: 'host:3', at: 300, from: A, to: B }]);
  });

  test('a host that moves to another of its devices is no change, and nor is a room this device holds one list of', () => {
    expect(hostHandovers([roster(1, dev(A))], roster(2, dev(A, 1)), A)).toEqual([]);
    expect(hostHandovers([], roster(9, dev(B)), B)).toEqual([]);
    expect(hostHandovers([roster(1, dev(A))], undefined, A)).toEqual([]);
  });

  test('across lists this device missed, who hosts now is known, but not who handed it over', () => {
    expect(hostHandovers([roster(1, dev(A))], roster(4, dev(B)), C)).toEqual([{ id: 'host:4', at: 400, to: B }]);
  });

  test('stays told, with who handed it over, once older lists are trimmed', () => {
    const chain = Array.from({ length: 200 }, (_, i) => roster(i + 1, i + 1 < 20 ? dev(A) : dev(B)));
    const kept = trimRosterHistoryPreservingHandoffs(chain, 64);
    expect(kept.length).toBeLessThanOrEqual(64);
    expect(hostHandovers(kept, chain.at(-1), B)).toEqual([{ id: 'host:20', at: 2000, from: A, to: B }]);
  });

  test('a member who joined after it is not told, unless let in with the earlier history', () => {
    const chain = (joins: MemberJoin[]) => [roster(1, dev(A)), roster(2, dev(B)), roster(3, dev(B), joins)];
    const told = (joins: MemberJoin[]) => { const c = chain(joins); return hostHandovers(c, c.at(-1), C).length; };
    expect(told([join(C, 250)])).toBe(0);
    expect(told([join(C, 250, true)])).toBe(1);
    expect(told([join(C, 150)])).toBe(1);
  });
});
