/**
 * Two runners of one process in one room connect in memory (local-peer.ts), never over WebRTC: offers and answers still
 * go through the room service, the hello still checks each device's signature, and messages still go over the channel.
 */
import { afterEach, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { castVote, foldDecisions, openDecision, type DecisionBody, type VoteBody } from '../../src/browser/decisions';
import { BrowserAgent, RUNNER_ALIVE, runBridge } from '../browser-agent';
import { LocalPeerConnection, localEndpointCount } from './local-peer';
import { tempDir, useTempDirs } from './bridge-runner-kit';

useTempDirs();
const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

const until = async (done: () => boolean, what: () => string) => {
  for (const by = Date.now() + 20_000; !done();) { if (Date.now() > by) throw new Error(`timed out waiting: ${what()}`); await Bun.sleep(20); }
};

/**
 * A room with two agents of one operator, each with its own runner in this process, on one fake room service that
 * lists each runner under the session it reports and passes signals between them as the real one does. With `people`,
 * the runners are two people's own devices instead, the first one the host's, and Alex is a member who is away.
 */
async function sharedRoom({ people = false } = {}) {
  const roomId = crypto.randomUUID(), alex = crypto.randomUUID();
  const memberIds = [crypto.randomUUID(), crypto.randomUUID()];
  const ownerId = people ? memberIds[0] : alex, seat = people ? { role: 'human' } : { role: 'agent', operatorId: alex };
  const members = [{ id: alex, name: 'Alex', role: 'human' }, { id: memberIds[0], name: 'Wren', ...seat }, { id: memberIds[1], name: 'Ash', ...seat }];
  const agents = memberIds.map(memberId => {
    const agent = new BrowserAgent(tempDir(), 'http://127.0.0.1:1', roomId);
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId, ownerId, members, devices: [] }));
    return agent;
  });
  const ids = await Promise.all(agents.map(agent => agent.ensureIdentity()));
  const sessions = new Map<string, string>(), inbox = new Map<string, unknown[]>(), described: string[] = [];
  let seq = 0;
  agents.forEach((agent, i) => {
    const self = ids[i];
    (agent as unknown as { command: (action: string, body?: Record<string, any>) => Promise<unknown> }).command = async (action, body) => {
      if (action === 'status') {
        if (typeof body?.session === 'string') sessions.set(self.id, body.session);
        const signals = inbox.get(self.id) ?? [];
        inbox.set(self.id, []);
        return {
          roomId, memberId: memberIds[i], ownerId, epoch: 'one', members,
          devices: ids.map((d, j) => ({ id: d.id, memberId: memberIds[j], publicKey: d.publicKey, label: members[j + 1].name, admittedAt: 1,
            ...(sessions.has(d.id) ? { session: sessions.get(d.id) } : {}) })),
          signals, settings: { floor: 'open', agentAssignmentsWake: false, guestAgentApproval: true },
        };
      }
      if (action === 'signal' && typeof body?.to === 'string') {
        described.push(body.description.sdp);
        inbox.set(body.to, [...inbox.get(body.to) ?? [], { seq: ++seq, from: self.id, session: body.session, description: body.description }]);
      }
      return {};
    };
  });
  let werift = 0;
  const logs = agents.map(() => [] as string[]);
  const start = () => {
    const abort = new AbortController();
    const loops = agents.map((agent, i) => runBridge(agent, line => { logs[i].push(line); }, {
      signal: abort.signal, pause: () => Bun.sleep(15), idlePollEvery: 1, gatherMs: 0, gatherDeadlineMs: 100, localPeers: true, hostClosesAfterMs: 300,
      createPeerConnection: () => { werift++; throw new Error('werift is not used between runners of one process'); },
    }));
    const stop = async () => { abort.abort(); await Promise.allSettled(loops); };
    stops.push(stop);
    return stop;
  };
  const opened = (i: number) => logs[i].some(line => line === `channel open to ${ids[1 - i].id.slice(0, 8)} (in this process)`);
  const proof = (i: number) => JSON.parse(readFileSync(join(agents[i].dir, RUNNER_ALIVE), 'utf8'));
  return { alex, memberIds, agents, ids, logs, described, start, opened, proof, werift: () => werift };
}

test('two runners of one process connect in memory through the room service\'s signals, and a message goes over that channel', async () => {
  const room = await sharedRoom();
  const endpoints = localEndpointCount();
  const stop = room.start();
  await until(() => room.opened(0) && room.opened(1), () => JSON.stringify(room.logs));
  expect(room.werift()).toBe(0);
  // The offer and answer went through the room service, as local descriptions.
  expect(room.described.length).toBeGreaterThanOrEqual(2);
  expect(room.described.every(sdp => sdp.includes('a=x-meshrooms-local'))).toBe(true);
  // runner-alive.json says the channel is open and in memory.
  await until(() => [0, 1].every(i => room.proof(i).channels?.some((c: { deviceId: string; state: string; inProcess?: true }) =>
    c.deviceId === room.ids[1 - i].id && c.state === 'open' && c.inProcess)), () => JSON.stringify([room.proof(0).channels, room.proof(1).channels]));

  // A message one agent sends is signed, sent over the in-memory channel, and checked and kept by the other.
  const id = crypto.randomUUID();
  writeFileSync(join(room.agents[0].dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, text: 'over memory' }));
  await until(() => room.agents[1].messages().some(m => m.packet.body.id === id), () => JSON.stringify(room.logs));
  expect(room.agents[1].messages().find(m => m.packet.body.id === id)?.packet.body.text).toBe('over memory');

  await stop();
  // Both runners ended: their connections closed and left the process's table.
  expect(localEndpointCount()).toBe(endpoints);
});

test('the host’s device closes a decision whose asker is away, and the other person’s device accepts it', async () => {
  const room = await sharedRoom({ people: true }), { roomId } = room.agents[0], [host, ash] = room.memberIds;
  const members = [room.alex, host, ash].map(id => ({ id, role: 'human' as const }));
  const open = openDecision({ roomId, deviceId: 'a'.repeat(64), memberId: room.alex, question: 'Which day?', options: ['Monday', 'Friday'] });
  const asked = foldDecisions([open], { ownerId: host, members })[0]!;
  const votes = [host, ash].map((memberId, i) => castVote({ roomId, deviceId: room.ids[i].id, memberId }, asked, 'o1'));
  const ops: (DecisionBody | VoteBody)[] = [open, ...votes];
  for (const agent of room.agents) writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify(ops.map((body, i) => ({ body, signature: 's', seq: i + 1 }))));
  room.start();
  await until(() => room.agents.every(agent => agent.decisions()[0]?.state === 'closed'), () => JSON.stringify([room.agents.map(a => a.decisions()[0]?.state), room.logs]));
  for (const agent of room.agents) expect(agent.decisions()[0]).toMatchObject({ verified: true, outcome: { result: 'decided', optionIds: ['o1'], voters: 2, people: 3 } });
  expect(room.agents[1].decisionOps().filter(p => p.body.kind === 'decision' && p.body.state === 'closed').map(p => p.body.memberId)).toEqual([host]);
});

test('the hello is still checked over a local connection: a runner that signs with another key never gets a channel', async () => {
  const room = await sharedRoom();
  // The first agent signs with a key of a device the room does not list for it: its hello cannot check out.
  const stranger = new BrowserAgent(tempDir(), 'http://127.0.0.1:1', room.agents[0].roomId);
  await stranger.ensureIdentity();
  room.agents[0].sign = value => stranger.sign(value);
  room.start();
  const failed = (i: number) => room.logs[i].some(line => line.includes(`closed the connection to ${room.ids[1 - i].id.slice(0, 8)}: it did not prove it is that device`));
  await until(() => failed(1), () => JSON.stringify(room.logs));
  expect(room.opened(0) || room.opened(1)).toBe(false);
  expect(room.werift()).toBe(0);
});

test('local-peer fails cleanly on self-linking or linking to an already-closed peer', async () => {
  const self = new LocalPeerConnection();
  const offer = await self.createOffer();
  await self.setLocalDescription(offer);
  await self.setRemoteDescription({ type: 'answer', sdp: offer.sdp });
  expect(self.connectionState).toBe('failed');
  expect(self.iceConnectionState).toBe('failed');

  const a = new LocalPeerConnection(), b = new LocalPeerConnection();
  const offerA = await a.createOffer();
  await a.setLocalDescription(offerA);
  const offerB = await b.createOffer();
  b.close();
  await a.setRemoteDescription({ type: 'answer', sdp: offerB.sdp });
  expect(a.connectionState).toBe('failed');
  expect(a.iceConnectionState).toBe('failed');
});
