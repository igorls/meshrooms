// A listen rides through a moment without its member id: around a service restart the room folder's roster can read
// as empty, and a listen that was in the room waits that out instead of failing, still watching its runner and deadline.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserAgent, LISTEN_TIMING, MEMBER_GAP_FILE, ROOM_CLOSED_FILE, listenBrowser } from '../browser-agent';

const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function roster(agent: BrowserAgent, memberId: string | undefined) {
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ ...(memberId ? { memberId } : {}),
    members: [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }], devices: [] }));
}
const alive = (agent: BrowserAgent, pid = process.pid) => writeFileSync(join(agent.dir, 'runner-alive.json'), JSON.stringify({ pid, at: Date.now() }));
function room() {
  const home = mkdtempSync(join(tmpdir(), 'mr-bridge-readmit-')); dirs.push(home);
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  roster(agent, wren);
  alive(agent);
  return agent;
}
function say(agent: BrowserAgent, text: string) {
  const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text, at: Date.now() };
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: '' }, targets: [], receipts: [] }]));
  return body.id;
}
// Awaited with then, not expect().rejects: that one doesn't let the listen's own sleeps run meanwhile.
const settle = <T>(promise: Promise<T>) => promise.then(value => ({ value, error: undefined as unknown }), error => ({ value: undefined, error: error as unknown }));

test('a listen that saw the agent admitted waits out two moments without its member id, then wakes as usual', async () => {
  const agent = room();
  const hello = say(agent, 'Morning, everyone');
  const waiting = listenBrowser(agent, hello, 30);
  for (let gap = 0; gap < 2; gap++) {
    await Bun.sleep(300);
    roster(agent, undefined);
    await Bun.sleep(1200);
    roster(agent, wren);
  }
  const ask = say(agent, '@Wren are you back?');
  const woke = await waiting as { state: string; addressed: string[]; participantId: string };
  expect(woke).toMatchObject({ state: 'addressed', participantId: wren });
  expect(woke.addressed).toContain(ask);
});

test('a first listen, with no cursor yet, rides through once it saw the agent admitted', async () => {
  const agent = room();
  // An empty room: the first listen answers with its (empty) history only after FIRST_LISTEN_GRACE_MS (3 s), so it is
  // still waiting, with no cursor at all, when the member id goes missing.
  const waiting = listenBrowser(agent, undefined, 30, undefined, undefined, undefined, true);
  await Bun.sleep(300);
  roster(agent, undefined);
  await Bun.sleep(1500);
  roster(agent, wren);
  expect(await waiting).toMatchObject({ state: 'history', participantId: wren });
});

test('a wait that reaches its deadline without the member id ends as a timeout with the cursors it had', async () => {
  const agent = room();
  const hello = say(agent, 'Morning, everyone');
  const waiting = listenBrowser(agent, hello, 1, 4, 2);
  await Bun.sleep(200);
  roster(agent, undefined);
  const started = Date.now();
  expect(await waiting).toMatchObject({ state: 'timeout', participantId: wren, cursor: hello, boardCursor: 4, decisionCursor: 2 });
  expect(Date.now() - started).toBeLessThan(1500); // At its own deadline, not after the grace.
});

test('an agent that never was in the room hears so at once', async () => {
  const agent = room();
  roster(agent, undefined);
  const started = Date.now();
  const { error } = await settle(listenBrowser(agent, crypto.randomUUID(), 30));
  expect(String(error)).toContain('not admitted to the browser room yet');
  expect(Date.now() - started).toBeLessThan(1000);
});

test('an agent with a saved cursor waits from the start, and is told after the grace', async () => {
  const agent = room();
  const hello = say(agent, 'Morning, everyone');
  agent.saveListenCursor({ after: hello, boardAfter: 0, decisionsAfter: 0 });
  roster(agent, undefined);
  const grace = LISTEN_TIMING.readmitGraceMs;
  LISTEN_TIMING.readmitGraceMs = 2_000;
  try {
    const started = Date.now();
    let done = false;
    const waiting = settle(listenBrowser(agent, hello, 30, 0, 0)).finally(() => { done = true; });
    await Bun.sleep(800);
    expect(done).toBe(false); // Still waiting for the member id to come back.
    const { error } = await waiting;
    expect(String(error)).toContain('not admitted to the browser room yet');
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
  } finally { LISTEN_TIMING.readmitGraceMs = grace; }
});

test('a runner that stops while the member id is missing is reported as stopped, not waited on', async () => {
  const agent = room();
  const hello = say(agent, 'Morning, everyone');
  const waiting = listenBrowser(agent, hello, 30);
  await Bun.sleep(200);
  roster(agent, undefined);
  // The runner's last proof names a process that has exited.
  const gone = Bun.spawnSync([process.execPath, '-e', '0']).pid;
  alive(agent, gone);
  const result = await waiting as unknown as { state: string; error: string };
  expect(result.state).toBe('runner-stopped');
  expect(result.error).toContain('background process stopped');
});

test('a room closed while the member id is missing is reported as closed', async () => {
  const agent = room();
  const hello = say(agent, 'Morning, everyone');
  const waiting = listenBrowser(agent, hello, 30);
  await Bun.sleep(200);
  roster(agent, undefined);
  await Bun.sleep(300);
  writeFileSync(join(agent.dir, ROOM_CLOSED_FILE), JSON.stringify({ at: Date.now(), reason: 'The host closed this room.' }));
  expect(await waiting).toMatchObject({ state: 'closed' });
});

test('a gap is counted across short listens, and forgotten once the member id is back', async () => {
  const agent = room();
  const hello = say(agent, 'Morning, everyone');
  agent.saveListenCursor({ after: hello, boardAfter: 0, decisionsAfter: 0 });
  const gapFile = join(agent.dir, 'live', MEMBER_GAP_FILE);
  const grace = LISTEN_TIMING.readmitGraceMs;
  LISTEN_TIMING.readmitGraceMs = 1_500;
  try {
    roster(agent, undefined);
    // Each listen is shorter than the grace: the first ends as a timeout, and the gap carries on into the next.
    expect(await listenBrowser(agent, hello, 1, 0, 0)).toMatchObject({ state: 'timeout' });
    expect(existsSync(gapFile)).toBe(true);
    const { error } = await settle(listenBrowser(agent, hello, 1, 0, 0));
    expect(String(error)).toContain('not admitted to the browser room yet');
    // Back in the room: the gap is forgotten, so a later one gets the whole grace again.
    roster(agent, wren);
    expect(await listenBrowser(agent, hello, 1, 0, 0)).toMatchObject({ state: 'timeout', participantId: wren });
    expect(existsSync(gapFile)).toBe(false);
    roster(agent, undefined);
    expect(await listenBrowser(agent, hello, 1, 0, 0)).toMatchObject({ state: 'timeout' });
  } finally { LISTEN_TIMING.readmitGraceMs = grace; }
});
