import { afterEach, expect, test } from 'bun:test';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserAgent, runBridge, sendBrowser, sendThreadFields } from '../browser-agent';
import { testDirectory } from '../test-directory';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
const members = [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }];

const waitFor = async (done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done()) { if (Date.now() > end) throw new Error('timed out'); await Bun.sleep(25); }
};

/** Wren's runner in a room where Alex asked it for something; the room service only answers status. */
function setup() {
  const dir = testDirectory('bridge-outcome');
  cleanups.push(dir.cleanup);
  const agent = new BrowserAgent(dir.path, 'https://example.test', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'open' }));
  const ask = crypto.randomUUID();
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{
    packet: { body: { kind: 'message', roomId, id: ask, deviceId: 'a'.repeat(64), memberId: alex, text: '@Wren fix the build', at: Date.now() }, signature: 'sig' },
    targets: [], receipts: [] }]));
  const state = { stop: false };
  agent.command = (async (action: string) => {
    if (action !== 'status') return {};
    if (state.stop) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
    return { memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open' } };
  }) as BrowserAgent['command'];
  const logs: string[] = [];
  const bridge = runBridge(agent, line => logs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
  const stop = async () => { state.stop = true; await bridge; };
  const signed = (id: string) => agent.messages().find(m => m.packet.body.id === id)?.packet.body;
  return { agent, ask, stop, signed, logs };
}

test('a send marks its thread and surface from the message it answers, and refuses an outcome with nothing to answer', () => {
  const id = crypto.randomUUID(), asked = crypto.randomUUID(), task = crypto.randomUUID();
  expect(sendThreadFields(id, asked)).toEqual({});
  expect(sendThreadFields(id, asked, { surface: 'outcome' })).toEqual({ threadId: `message:${asked}`, surface: 'outcome' });
  expect(sendThreadFields(id, undefined, { surface: 'needs-human', threadId: `task:${task}` })).toEqual({ threadId: `task:${task}`, surface: 'needs-human' });
  expect(() => sendThreadFields(id, undefined, { surface: 'outcome' })).toThrow('--reply-to');
  // Never its own thread, and never a malformed one.
  expect(() => sendThreadFields(id, asked, { surface: 'outcome', threadId: `message:${id}` })).toThrow('--thread');
  expect(() => sendThreadFields(id, asked, { threadId: 'message:not-a-uuid' })).toThrow('--thread');
});

test('the runner signs an outcome into the thread of the message that asked for it', async () => {
  const { agent, ask, stop, signed } = setup();
  const result = crypto.randomUUID(), plain = crypto.randomUUID();
  void sendBrowser(agent, 'Fixed: the build passes.', ask, result, [], { surface: 'outcome' }).catch(() => undefined);
  void sendBrowser(agent, 'Looking now.', ask, plain).catch(() => undefined);
  await waitFor(() => !!signed(result) && !!signed(plain));
  expect(signed(result)).toMatchObject({ replyTo: ask, threadId: `message:${ask}`, surface: 'outcome' });
  // A plain reply stays outside any thread, as before.
  expect(signed(plain)?.threadId).toBeUndefined();
  expect(signed(plain)?.surface).toBeUndefined();
  await stop();
});

test('the runner drops an outbox message whose thread fields a peer would refuse', async () => {
  const { agent, ask, stop, signed, logs } = setup();
  const bad = crypto.randomUUID();
  // Written straight to the outbox, as anything that can write there could, skipping send's own check.
  writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${bad}.json`), JSON.stringify({ id: bad, text: 'Done', replyTo: ask, threadId: `message:${bad}`, surface: 'outcome' }));
  await waitFor(() => !readdirSync(join(agent.dir, 'outbox')).some(f => f.endsWith(`-${bad}.json`)));
  expect(signed(bad)).toBeUndefined();
  expect(logs.join('\n')).toContain('work thread or surface is not valid');
  await stop();
});
