import { afterEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDecision, type DecisionBody } from '../../src/browser/decisions';
import { DEFAULT_ROOM_SETTINGS, type RoomStatus } from '../../src/browser/protocol';
import type { RelayClient, RelayClientOptions } from '../../src/browser/relay-client';
import { encryptRelayEnvelope, signRoster, type RosterEntry } from '../../src/browser/relay-crypto';
import {
  admissionEarlierShares, admissionShares, BrowserAgent, buildNextHostRoster, listenPlan, listenSnapshot, peekWork, recordLocalAdmission, writeWantedHistory,
  type Stored,
} from '../browser-agent';
import { cleanupTrust, deviceAbove, entryOf, hostedRoom, listed, lowestAgent, rosterOf, startBridge, tempDir, until } from './bridge-trust-kit';

/**
 * What new members can see, on the desktop daemon (src/browser/roster-newcomers.ts): as the roster's host it signs the
 * setting, and the earlier history with the member it lets in with it and nobody already there; and an agent let in with
 * the earlier history is woken by none of it.
 */

afterEach(cleanupTrust);

/** A relay that is always connected and records what the bridge hands it. */
function recordingRelay(agent: BrowserAgent) {
  const sent: { packet: any; recipients: string[] }[] = [];
  let deliver: RelayClientOptions['onEnvelope'] | undefined, cursor = 0;
  const relay = {
    isConnected: () => true, statusLive: false, currentFileInFlightBytes: 0, pendingPrimaryCount: 0, abandonedCursors: 0, lastHeardAt: 0,
    queueStats: () => ({}), start() {}, stop() {}, reconnect() {}, watchStatus() {}, ackStatus() {}, ackCursor() {},
    getSealedState: async () => ({ state: undefined }), putSealedState: async () => ({}), drainOnce: async () => ({ frames: [] }), ackCursors: async () => {},
    enqueuePacket(packet: unknown, opts: { recipients: { id: string }[] }) { sent.push({ packet, recipients: opts.recipients.map(r => r.id) }); return crypto.randomUUID(); },
  };
  (agent as unknown as { createRelayClient: (o: Partial<RelayClientOptions>) => Promise<RelayClient> }).createRelayClient = async o => { deliver = o.onEnvelope; return relay as unknown as RelayClient; };
  return { sent, ready: () => !!deliver, deliver: (envelope: unknown) => { cursor++; void deliver!(envelope as never, { cursor } as never); } };
}

test('the host bridge lets a new member in with the earlier history ticked for it, and gives it to nobody already there', async () => {
  const room = await hostedRoom();
  room.svc.mode = 'take';
  const relay = recordingRelay(room.bridge);
  const guest = await deviceAbove(room.self.id, crypto.randomUUID()), second = await deviceAbove(room.self.id, room.alexMember);
  const rec = async (d: typeof guest) => { const e = await entryOf(room.roomId, d); return { ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, 's'), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, cap: e.cap }; };
  const guestRecord = await rec(guest), secondRecord = await rec(second);
  let extra: { members: object[]; devices: object[] } = { members: [], devices: [] };
  startBridge(room.bridge, () => { const s = room.status(); return { ...s, members: [...s.members!, ...extra.members], devices: [...s.devices!, ...extra.devices] } as RoomStatus; }, {}, { publish: room.publish });
  await until(() => relay.ready(), 'the relay');
  const admit = (d: typeof guest) => recordLocalAdmission(room.bridge.dir, { id: d.id, publicKey: d.signPub }, { bound: true, decided: true }, { memberId: d.memberId, role: 'human' }, Date.now(), room.svc.stored, { history: true });
  admit(guest);
  extra = { members: [{ id: guest.memberId, name: 'Guest', role: 'human' }], devices: [guestRecord] };
  const given = () => room.svc.stored.body.memberJoins!.filter(j => j.history).map(j => j.id);
  await until(() => room.svc.stored.body.devices.some(d => d.id === guest.id), 'the guest listed');
  // In the first roster that lists it, not in one after.
  expect(room.svc.kept.filter(r => r.body.devices.some(d => d.id === guest.id)).every(r => r.body.memberJoins!.find(j => j.id === guest.memberId)!.history === true)).toBe(true);
  // Alex was there without it: another device of theirs, let in with the tick, and the setting change nothing for them.
  admit(second);
  extra = { ...extra, devices: [guestRecord, secondRecord] };
  await until(() => room.svc.stored.body.devices.some(d => d.id === second.id), 'the second device listed');
  writeWantedHistory(room.bridge.dir, 'all', room.svc.stored);
  await until(() => room.svc.stored.body.newcomersSeeAll !== undefined, 'the setting signed');
  expect(given()).toEqual([guest.memberId]);
}, 60_000);

test('ticks at an admission share what was ticked, and nothing else', async () => {
  const room = await hostedRoom();
  const dir = tempDir(), guest = await deviceAbove(room.self.id, crypto.randomUUID());
  const entry = await entryOf(room.roomId, guest);
  const rec = (e: RosterEntry) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, cap: e.cap });
  const before = room.status(), status = { ...before, members: [...before.members!, { id: guest.memberId, name: 'Guest', role: 'human' }], devices: [...before.devices!, rec(entry)] } as unknown as RoomStatus;
  const next = async () => (await buildNextHostRoster(status, room.self.id, room.v1, v => room.bridge.sign(v), Date.now(), 0, () => true, undefined, [], false, new Set(), () => undefined, [], undefined,
    new Set(admissionShares(dir)), () => new Set(admissionEarlierShares(dir))))!.body.memberJoins!.find(j => j.id === guest.memberId)!;
  const admit = (ticks: { workspace?: boolean; history?: boolean }) => recordLocalAdmission(dir, { id: guest.id, publicKey: guest.signPub }, { bound: true, decided: true }, { memberId: guest.memberId, role: 'human' }, Date.now(), undefined, ticks);
  admit({ history: true });
  expect(await next()).toMatchObject({ history: true });
  expect((await next()).workspace).toBeUndefined();
  // Admitted again without it: the newest admission is the one that counts.
  admit({ workspace: true });
  expect((await next()).history).toBeUndefined();
  expect((await next()).workspace).toBe(true);
});

/** An agent, Wren, that joined at `joined` with the earlier history, in a room whose host, Alex, was there before. */
async function newcomerAgent(joined: number) {
  const roomId = crypto.randomUUID(), alexMember = crypto.randomUUID(), wrenMember = crypto.randomUUID();
  const agent = await lowestAgent(roomId, false), self = await agent.ensureIdentity();
  const alex = await deviceAbove(self.id, alexMember);
  const entries: RosterEntry[] = [{ ...await entryOf(roomId, alex), admittedAt: 1 },
    { id: self.id, sign: self.publicKey, ...await agent.encBinding(), memberId: wrenMember, role: 'agent', operatorId: alexMember, admittedAt: joined }];
  const plain = await rosterOf(roomId, alex, entries);
  const v1 = await signRoster({ ...plain.body, memberJoins: plain.body.memberJoins!.map(j => (j.id === wrenMember ? { ...j, history: true as const } : j)) }, alex.sign);
  const members = [{ id: alexMember, name: 'Alex', role: 'human' as const }, { id: wrenMember, name: 'Wren', role: 'agent' as const, operatorId: alexMember }];
  const said = async (text: string, at: number, seq: number) => {
    const body = { kind: 'message' as const, roomId, id: crypto.randomUUID(), deviceId: alex.id, memberId: alexMember, text, at, seq, visibility: 'members' as const, audienceUntil: at < joined ? 1 : joined, audienceRoster: 1 };
    return { body, signature: await alex.sign(body) };
  };
  return { roomId, agent, self, alex, alexMember, wrenMember, entries, v1, members, said };
}

test('an agent given the earlier history asks for it, keeps it, and is woken by none of it', async () => {
  const joined = Date.now() - 60_000, r = await newcomerAgent(joined);
  r.agent.recordVerifiedRoster(r.v1);
  const relay = recordingRelay(r.agent);
  const record = (e: RosterEntry, session: string) => ({ ...listed({ id: e.id, signPub: e.sign, memberId: e.memberId }, session), enc: e.enc, encVersion: e.encVersion, encSig: e.encSig, cap: e.cap });
  startBridge(r.agent, () => ({ roomId: r.roomId, epoch: 'e', hostOnline: true, deviceId: r.self.id, memberId: r.wrenMember, ownerId: r.alexMember, relayUrl: 'ws://127.0.0.1:1/api/relay/v1',
    members: r.members, devices: [record(r.entries[1]!, 's-self'), record(r.entries[0]!, 's-alex')], roster: r.v1, settings: { ...DEFAULT_ROOM_SETTINGS } }) as unknown as RoomStatus);
  const asks = () => relay.sent.filter(s => s.packet.kind === 'history-have' && s.recipients.includes(r.alex.id)).length;
  await until(() => relay.ready() && asks() > 0, 'the agent asking');
  relay.deliver(await encryptRelayEnvelope({ kind: 'history', roomId: r.roomId, entries: [await r.said('@Wren look at this from last month', 100, 1)], done: true }, {
    room: r.roomId, from: r.alex.id, id: 'h-1', seq: 1, rosterVersion: 1, lane: 'primary', recipients: [r.entries[1]!], sign: r.alex.sign }));
  await until(() => r.agent.messages().length === 1, 'the earlier message kept');
  expect(r.agent.earlierBefore()).toBe(joined);
  expect(r.agent.view().messages[0]).toMatchObject({ beforeJoined: true, mentions: [r.wrenMember] });
  expect(peekWork(r.agent)).toMatchObject({ admitted: true, work: false, addressed: [] });
}, 60_000);

test('old mentions and old asks for advice are read, not answered; what was said since the agent joined still wakes it', async () => {
  const joined = Date.now() - 60 * 60_000, r = await newcomerAgent(joined);
  writeFileSync(join(r.agent.dir, 'members.json'), JSON.stringify({ memberId: r.wrenMember, ownerId: r.alexMember, members: r.members, devices: [] }));
  writeFileSync(join(r.agent.dir, 'settings.json'), JSON.stringify({ floor: 'humans-first' }));
  const put = (messages: Stored[]) => writeFileSync(join(r.agent.dir, 'messages.json'), JSON.stringify(messages));
  const kept = (packet: Awaited<ReturnType<typeof r.said>>, replicated = true) => ({ packet, targets: [], receipts: [], ...(replicated ? { replicated: true as const } : {}) }) as Stored;
  const old = kept(await r.said('@Wren old question', joined - 10 * 60_000, 1));
  put([old]);
  const ask = (at: number) => ({ ...openDecision({ roomId: r.roomId, deviceId: r.alex.id, memberId: r.alexMember, question: 'Which one?', options: ['A', 'B'], askAgents: true } as never), at }) as DecisionBody;
  const oldAsk = ask(joined - 60 * 60_000), newAsk = ask(joined + 5_000);
  const decisions = (...ops: DecisionBody[]) => writeFileSync(join(r.agent.dir, 'decisions.json'), JSON.stringify(ops.map((body, i) => ({ body, signature: 's', seq: i + 1 }))));
  decisions(oldAsk);
  const look = () => listenSnapshot(r.agent, listenPlan(r.agent).plan, true)!;
  r.agent.recordVerifiedRoster(r.v1);
  expect(look().result).toMatchObject({ state: 'history', addressed: [] });
  expect(look().wakes.asked).toEqual([]);
  expect(peekWork(r.agent).work).toBe(false);
  // Sent while it was here, one from a device whose clock is behind among them: it wakes the agent as always.
  const direct = kept(await r.said('@Wren welcome', joined - 20_000, 2), false), fetched = kept(await r.said('@Wren one more', joined + 10_000, 3));
  put([old, direct, fetched]);
  decisions(oldAsk, newAsk);
  expect(look().result.addressed).toEqual([direct.packet.body.id, fetched.packet.body.id]);
  expect(look().wakes.asked.map(d => d.id)).toEqual([newAsk.decisionId]);
});
