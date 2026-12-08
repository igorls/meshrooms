/** Deleting a message across real channels: live, on reconnect, and relayed in a sync envelope. */
import { expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserAgent, ROOM_CLOSED_FILE, runBridge } from './browser-agent';
import { initPerson, joinRoom, personAgent, personRoomStatus, queueMessage, queueRetract } from './person';
import { deviceId } from '../src/browser/protocol';
import { hostedRoom, folders, until, noRunner, quiet, runnerAndPeers, usePersonSandbox } from './person-test-kit';

usePersonSandbox();

test('a deletion crosses real channels: at once to a device that is there, and on reconnecting to one that was away', async () => {
  const room = await hostedRoom();
  const person = async (name: string) => {
    const { home } = folders(), { deviceId } = await initPerson(home);
    await joinRoom({ url: room.url, kind: 'person', name, label: 'Meshrooms app' }, noRunner, home);
    return { deviceId, agent: personAgent(room.roomId, home) };
  };
  const robin = await person('Robin'), sam = await person('Sam');
  // Two runners at a real runner's pace or near it: faster than this, the room service rate-limits them.
  const run = (agent: BrowserAgent) => runBridge(agent, quiet, { pause: () => Bun.sleep(250) }).catch(error => error);
  const robinRuns = run(robin.agent); let samRuns = run(sam.agent);
  for (const { id } of (await room.host.status(room.roomId)).requests!) await room.host.send('decide', room.roomId, { requestId: id, admit: true });
  const linked = (from: typeof robin, to: typeof robin) => personRoomStatus(from.agent)?.connected.includes(to.deviceId);
  await until(() => linked(robin, sam) && linked(sam, robin), 40_000);
  const held = (id: string) => sam.agent.messages().find(m => m.packet.body.id === id);
  const onDisk = () => readFileSync(join(sam.agent.dir, 'messages.json'), 'utf8');

  const live = await queueMessage(robin.agent, { text: 'said while both are here' });
  await until(() => held(live.messageId));
  expect(await queueRetract(robin.agent, { messageId: live.messageId })).toMatchObject({ status: 'shared' });
  await until(() => held(live.messageId)?.retracted);
  expect(onDisk()).not.toContain('said while both are here');

  const missed = await queueMessage(robin.agent, { text: 'deleted while Sam is away' });
  await until(() => held(missed.messageId));
  // Sam's runner stops; nothing else about the room changes.
  const command = sam.agent.command.bind(sam.agent);
  sam.agent.command = async () => { throw Object.assign(new Error('stopped for this test'), { status: 410, code: 'room-closed' }); };
  await samRuns;
  sam.agent.command = command;
  rmSync(join(sam.agent.dir, ROOM_CLOSED_FILE), { force: true });
  await until(() => !linked(robin, sam), 40_000);
  expect(await queueRetract(robin.agent, { messageId: missed.messageId })).toMatchObject({ status: 'shared' });
  expect(onDisk()).toContain('deleted while Sam is away');

  samRuns = run(sam.agent);
  await until(() => held(missed.messageId)?.retracted, 40_000);
  expect(onDisk()).not.toContain('deleted while Sam is away');
  expect(sam.agent.retractOps().map(op => op.body.target)).toEqual([live.messageId, missed.messageId]);

  await room.host.send('close', room.roomId);
  expect((await robinRuns as { status?: number }).status).toBe(410);
  expect((await samRuns as { status?: number }).status).toBe(410);
}, 120_000);

test('a live retraction requires sender deviceId; a relayed retraction via sync envelope counts by who signed it', async () => {
  const { sam, peers: [robin, wren], held, onDisk, finish } = await runnerAndPeers(['Robin', 'Wren']);
  const message = await wren!.say('the secret'), id = message.body.id;
  wren!.send(message);
  await until(() => held(id));
  // Robin claims to be Wren with Robin's own key, alters what Wren signed, or replays Wren's live packet directly: none gets through.
  robin!.send(await robin!.retract(id, wren!.memberId));
  const real = await wren!.retract(id);
  robin!.send({ ...real, body: { ...real.body, at: real.body.at + 1 } });
  robin!.send(real);
  // Packets are handled in order, so once this one is stored all three before it were refused.
  const marker = await robin!.say('after those');
  robin!.send(marker);
  await until(() => held(marker.body.id));
  expect(onDisk()).toContain('the secret');
  // Relayed inside a retractions sync envelope, Wren's genuine signature is verified and applied.
  robin!.send({ kind: 'retractions', roomId: sam.roomId, ops: [real] });
  await until(() => held(id)?.retracted);
  expect(onDisk()).not.toContain('the secret');
  await finish();
}, 90_000);
