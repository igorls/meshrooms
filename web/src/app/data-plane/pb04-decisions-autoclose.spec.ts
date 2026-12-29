import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Decision, DecisionBody, VoteBody } from '@domain/browser/decisions';
import { DEFAULT_ROOM_SETTINGS, type RoomStatus } from '@domain/browser/protocol';
import { makeFakeRoomSource } from './data-plane.contract';
import { InThreadDataPlane } from './in-thread-data-plane';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const DEC_ID = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';
const CAROL = '77777777-7777-4777-8777-777777777777';
const DEV_CAROL = 'c'.repeat(64);
const DEV_ME = 'a'.repeat(64);
const DEV_BOB = 'b'.repeat(64);

function makeStatus(memberId = ME): RoomStatus {
  return {
    roomId: ROOM_ID,
    title: 'Decisions Room',
    epoch: '1',
    hostOnline: true,
    deviceId: DEV_ME,
    memberId,
    ownerId: ME,
    members: [
      { id: ME, name: 'Igor', role: 'human' },
      { id: BOB, name: 'Bob', role: 'human' },
    ],
    devices: [
      { id: DEV_ME, publicKey: 'pk-me', label: 'Chrome', memberId: ME, admittedAt: 1 },
      { id: DEV_BOB, publicKey: 'pk-bob', label: 'Firefox', memberId: BOB, admittedAt: 1 },
    ],
    requests: [],
  };
}

function makeOpenOp(overrides: Partial<DecisionBody> = {}): DecisionBody {
  return {
    kind: 'decision',
    roomId: ROOM_ID,
    id: '55555555-5555-4555-8555-555555555555',
    deviceId: DEV_ME,
    memberId: ME,
    createdBy: ME,
    at: 1_000,
    decisionId: DEC_ID,
    revision: 1,
    question: 'Ship beta?',
    context: '',
    mode: 'choice',
    options: [
      { id: 'o1', label: 'Yes', addedBy: ME },
      { id: 'o2', label: 'No', addedBy: ME },
    ],
    askAgents: [],
    closesAt: null,
    state: 'open',
    ...overrides,
  };
}

let voteSeq = 0;
function makeVoteOp(memberId: string, deviceId: string, optionId: string, at = 2_000): VoteBody {
  const hex = (++voteSeq).toString(16).padStart(12, '0');
  return {
    kind: 'vote',
    roomId: ROOM_ID,
    id: `66666666-6666-4666-8666-${hex}`,
    deviceId,
    memberId,
    at,
    createdBy: ME,
    decisionId: DEC_ID,
    optionId,
    comment: '',
    revision: 1,
  };
}

const START_CTX = {
  isLocal: false,
  accessTicket: null,
  pairLink: null,
  hostPins: {},
  createRoomHash: false,
  desktopAppHash: false,
  locale: 'en',
  formatLocale: 'en-US',
} as const;

describe('PB-04: browser decision auto-close and vote-race retry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto-closes the creator’s open decision immediately when majority is reached', async () => {
    const fake = makeFakeRoomSource();
    const closedCalls: Decision[] = [];
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, ev) =>
      origOpen(roomId, deviceId, {
        ...ev,
        ready: session => {
          session.reviseDecision = async (d, change) => {
            if (change.close) closedCalls.push(d);
          };
          ev.ready(session);
        },
      });

    const plane = new InThreadDataPlane(fake.source, { now: () => 5_000, decisionCloseIntervalMs: 60_000 });
    await plane.start(START_CTX);
    await plane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });

    const roomEv = fake.getEvents()!;
    roomEv.status(makeStatus(ME));
    roomEv.decisions([
      makeOpenOp(),
      makeVoteOp(ME, DEV_ME, 'o1', 2_000),
      makeVoteOp(BOB, DEV_BOB, 'o1', 3_000),
    ]);

    await Promise.resolve();
    expect(closedCalls.length).toBe(1);
    expect(closedCalls[0].id).toBe(DEC_ID);
    plane.dispose();
  });

  it('holds deadline-only close during initial grace, then closes and retries after a vote-race rejection', async () => {
    vi.useFakeTimers();
    let clock = 10_500;
    let attempts = 0;
    const fake = makeFakeRoomSource();
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, ev) =>
      origOpen(roomId, deviceId, {
        ...ev,
        ready: session => {
          session.reviseDecision = async (_d, change) => {
            if (!change.close) return;
            attempts++;
            if (attempts === 1) throw new Error('vote race conflict');
          };
          ev.ready(session);
        },
      });

    const plane = new InThreadDataPlane(fake.source, {
      now: () => clock,
      decisionCloseIntervalMs: 5_000,
      decisionGraceMs: 10_000,
    });
    await plane.start(START_CTX);
    await plane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });

    const roomEv = fake.getEvents()!;
    roomEv.status(makeStatus(ME));
    // Already past deadline (10_000) on initial load, but held during 10s grace for peer sync.
    roomEv.decisions([makeOpenOp({ closesAt: 10_000 })]);
    await Promise.resolve();
    expect(attempts).toBe(0);

    // Advance 5s (still within 10s grace): still held.
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(0);

    // Advance past 10s grace: attempt 1 rejects (vote race), next 5s tick retries and succeeds.
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(1);

    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(2);

    // Once `lost` fires (another tab took the room), timer stops and never retries again.
    roomEv.lost();
    clock += 15_000;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(attempts).toBe(2);
    plane.dispose();
  });

  it('closes once the votes the host asked for are in, after the initial grace', async () => {
    vi.useFakeTimers();
    let clock = 5_000;
    const closed: Decision[] = [];
    const fake = makeFakeRoomSource();
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, ev) =>
      origOpen(roomId, deviceId, {
        ...ev,
        ready: session => {
          session.reviseDecision = async (d, change) => {
            if (change.close) closed.push(d);
          };
          ev.ready(session);
        },
      });
    const plane = new InThreadDataPlane(fake.source, {
      now: () => clock,
      decisionCloseIntervalMs: 5_000,
      decisionGraceMs: 10_000,
    });
    await plane.start(START_CTX);
    await plane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });
    const roomEv = fake.getEvents()!;
    const status = makeStatus(ME);
    const people = ['5', '6', '7'].map(n => ({
      id: `${n.repeat(8)}-3333-4333-8333-333333333333`, name: `Person ${n}`, role: 'human' as const,
    }));
    const crowd = { ...status, members: [...(status.members ?? []), ...people] };
    roomEv.status(crowd);
    roomEv.decisions([makeOpenOp(), makeVoteOp(ME, DEV_ME, 'o1', 2_000), makeVoteOp(BOB, DEV_BOB, 'o1', 3_000)]);
    clock += 15_000;
    await vi.advanceTimersByTimeAsync(15_000);
    // Two of five is no majority, so it stays open until the host asks for two votes.
    expect(closed.length).toBe(0);
    roomEv.status({ ...crowd, settings: { ...DEFAULT_ROOM_SETTINGS, decisionRules: { minVotes: 2 } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed.map(d => d.votesNeeded)).toEqual([2]);
    plane.dispose();
  });

  it('closes another member’s decision as the host, once their device hasn’t for a minute', async () => {
    vi.useFakeTimers();
    const run = async (viewer: string, online: boolean) => {
      let clock = 5_000;
      const closed: string[] = [];
      const fake = makeFakeRoomSource();
      const origOpen = fake.source.open.bind(fake.source);
      fake.source.open = (roomId, deviceId, ev) =>
        origOpen(roomId, deviceId, {
          ...ev,
          ready: session => {
            session.reviseDecision = async (d, change) => {
              if (change.close) closed.push(d.createdBy);
            };
            ev.ready(session);
          },
        });
      const plane = new InThreadDataPlane(fake.source, {
        now: () => clock,
        decisionCloseIntervalMs: 5_000,
        decisionGraceMs: 10_000,
      });
      await plane.start(START_CTX);
      await plane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });
      const roomEv = fake.getEvents()!;
      const status = makeStatus(viewer);
      roomEv.status({
        ...status,
        ownerId: BOB,
        members: [...(status.members ?? []), { id: CAROL, name: 'Carol', role: 'human' }],
        devices: [
          ...(status.devices ?? []),
          { id: DEV_CAROL, publicKey: 'pk-carol', label: 'Safari', memberId: CAROL, admittedAt: 1, ...(online ? { session: 's-1' } : {}) },
        ],
      });
      // ME asked and is away; two of the three people already agree.
      roomEv.decisions([makeOpenOp(), makeVoteOp(BOB, DEV_BOB, 'o1', 2_000), makeVoteOp(CAROL, DEV_CAROL, 'o1', 3_000)]);
      const pass = async (ms: number) => {
        for (let t = 0; t < ms; t += 5_000) {
          clock += 5_000;
          await vi.advanceTimersByTimeAsync(5_000);
        }
        return closed.length;
      };
      const early = await pass(50_000);
      const later = await pass(20_000);
      plane.dispose();
      return [early, later];
    };
    expect(await run(BOB, true)).toEqual([0, 1]);
    // Nobody else is online, so the host's device may lack votes.
    expect(await run(BOB, false)).toEqual([0, 0]);
    // Not the host.
    expect(await run(CAROL, true)).toEqual([0, 0]);
  });

  it('goes by the member the verified roster gives this device, not the room service’s word', async () => {
    const run = async (status: RoomStatus) => {
      const fake = makeFakeRoomSource();
      let attempts = 0;
      const origOpen = fake.source.open.bind(fake.source);
      fake.source.open = (roomId, deviceId, ev) =>
        origOpen(roomId, deviceId, {
          ...ev,
          ready: session => {
            session.reviseDecision = async () => {
              attempts++;
            };
            ev.ready(session);
          },
        });
      const plane = new InThreadDataPlane(fake.source, { now: () => 5_000, decisionCloseIntervalMs: 60_000 });
      await plane.start(START_CTX);
      await plane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });
      const roomEv = fake.getEvents()!;
      roomEv.status(status);
      roomEv.decisions([makeOpenOp(), makeVoteOp(ME, DEV_ME, 'o1', 2_000), makeVoteOp(BOB, DEV_BOB, 'o1', 3_000)]);
      await Promise.resolve();
      plane.dispose();
      return attempts;
    };
    // The service names this device ME, the roster BOB: the decision is not this device's to close.
    expect(await run({ ...makeStatus(ME), trust: { unconfirmed: [], member: BOB } })).toBe(0);
    // The service names it BOB, the roster ME: it is.
    expect(await run({ ...makeStatus(BOB), trust: { unconfirmed: [], member: ME } })).toBe(1);
  });

  it('does not auto-close decisions created by another member or on local daemon source', async () => {
    let attempts = 0;
    const fake = makeFakeRoomSource({ isLocal: false });
    const origOpen = fake.source.open.bind(fake.source);
    fake.source.open = (roomId, deviceId, ev) =>
      origOpen(roomId, deviceId, {
        ...ev,
        ready: session => {
          session.reviseDecision = async () => {
            attempts++;
          };
          ev.ready(session);
        },
      });

    const plane = new InThreadDataPlane(fake.source, {
      now: () => 20_000,
      decisionCloseIntervalMs: 60_000,
      decisionGraceMs: 0,
    });
    await plane.start(START_CTX);
    await plane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });
    const roomEv = fake.getEvents()!;
    // Logged in as BOB, while ME created the decision.
    roomEv.status(makeStatus(BOB));
    roomEv.decisions([makeOpenOp({ closesAt: 10_000 })]);
    await Promise.resolve();
    expect(attempts).toBe(0);
    plane.dispose();

    // Local daemon source: daemon closes its own decisions, browser plane skips.
    const localFake = makeFakeRoomSource({ isLocal: true });
    let localAttempts = 0;
    const origLocalOpen = localFake.source.open.bind(localFake.source);
    localFake.source.open = (roomId, deviceId, ev) =>
      origLocalOpen(roomId, deviceId, {
        ...ev,
        ready: session => {
          session.reviseDecision = async () => {
            localAttempts++;
          };
          ev.ready(session);
        },
      });
    const localPlane = new InThreadDataPlane(localFake.source, {
      now: () => 20_000,
      decisionCloseIntervalMs: 60_000,
      decisionGraceMs: 0,
    });
    await localPlane.start({ ...START_CTX, isLocal: true });
    await localPlane.open(ROOM_ID, { zoom: 'focused', expandedStacks: [], expandedFolds: [] });
    const localEv = localFake.getEvents()!;
    localEv.status(makeStatus(ME));
    localEv.decisions([makeOpenOp({ closesAt: 10_000 })]);
    await Promise.resolve();
    expect(localAttempts).toBe(0);
    localPlane.dispose();
  });
});
