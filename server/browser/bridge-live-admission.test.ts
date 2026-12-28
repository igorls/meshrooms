/**
 * CLI end-to-end test for `listen --until-addressed` waiting-for-host admission, declined requests,
 * stale removedSince handling, and --parent/--no-session-check validation.
 * Split from bridge-live.test.ts for parallel execution.
 */
import { afterEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserAgent, RUNNER_ALIVE } from '../browser-agent';
import { EXIT_CODE, agentCli } from '../agent-cli';
import { LIVE_EXIT, LIVE_TIMING, readLease } from '../agent-live';
import { deviceId as deviceIdOf } from '../../src/browser/protocol';
import { fakeRunner } from './fake-runner';
import { alex, cleanupLiveDirs, deviceId, inHome, roster, tempDir } from './bridge-live-kit';

afterEach(cleanupLiveDirs);

test('listen --until-addressed through the CLI handles waiting-for-host admission, declined requests, stale removedSince, and --parent validation', async () => {
  expect(LIVE_TIMING.attachPollMs).toBe(2_000);
  const home = tempDir(), roomId = crypto.randomUUID();
  let mode: 'pending' | 'declined' = 'pending';
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method === 'GET') return Response.json({ ok: true });
    const { command, publicKey } = await request.json() as any;
    return Response.json({ roomId: command.roomId, deviceId: await deviceIdOf(publicKey), title: 'Room', epoch: 'e', hostOnline: true,
      request: { state: mode, kind: 'agent', expiresAt: Date.now() + 60_000 } });
  } });
  const agent = new BrowserAgent(home, `http://127.0.0.1:${server.port}`, roomId);
  await agent.ensureIdentity();
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'humans-first' }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: `http://127.0.0.1:${server.port}`, roomId }));
  const fakes: { kill: () => void }[] = [];
  const savedHb = process.env.MESHROOMS_LIVE_HEARTBEAT_MS;
  process.env.MESHROOMS_LIVE_HEARTBEAT_MS = '100';
  try {
    const runner = await fakeRunner(join(home, 'fake'), roomId, { proofFile: join(agent.dir, RUNNER_ALIVE) });
    fakes.push(runner);
    writeFileSync(join(agent.dir, 'runner.pid'), String(runner.pid));
    writeFileSync(join(agent.dir, 'runner.json'), JSON.stringify({ pid: runner.pid, version: null, started: runner.started }));
    await inHome(home, async () => {
      // Invalid --parent values are rejected cleanly.
      for (const bad of ['0', '-5', 'abc', '1.5']) {
        await expect(agentCli(['listen', '--room', roomId, '--until-addressed', '--parent', bad])).rejects.toThrow('--parent');
      }
      // Dead parent PID exits 6 (parent-exited) immediately and leaves no lease behind.
      const parentGone = await agentCli(['listen', '--room', roomId, '--until-addressed', '--parent', '2147483000']) as Record<string | symbol, unknown>;
      expect(parentGone).toMatchObject({ state: 'parent-exited', roomId });
      expect(parentGone[EXIT_CODE]).toBe(LIVE_EXIT.parentExited);
      expect(readLease(agent.dir)).toBeUndefined();

      // Declined join request while waiting-for-host exits 4 (rejected).
      mode = 'declined';
      const declined = await agentCli(['listen', '--room', roomId, '--until-addressed', '--no-session-check']) as Record<string | symbol, unknown>;
      expect(declined).toMatchObject({ state: 'rejected', roomId });
      expect(declined[EXIT_CODE]).toBe(LIVE_EXIT.removed);
      expect(readLease(agent.dir)).toBeUndefined();

      // Pending admission waits cleanly until members.json gets memberId, even if an older runner left a stale removedSince.
      mode = 'pending';
      writeFileSync(join(agent.dir, RUNNER_ALIVE), JSON.stringify({ pid: runner.pid, at: Date.now() - 10_000, loopAt: Date.now(), removedSince: Date.now() - 20_000 }));
      const mentionId = crypto.randomUUID();
      setTimeout(() => {
        writeFileSync(join(agent.dir, 'members.json'), JSON.stringify(roster));
        const body = { kind: 'message', roomId, id: mentionId, deviceId, memberId: alex, text: '@Wren welcome!', at: Date.now() };
        writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{ packet: { body, signature: '' }, targets: [], receipts: [] }]));
      }, 150);
      const admitted = await agentCli(['listen', '--room', roomId, '--until-addressed', '--no-session-check']) as Record<string | symbol, unknown>;
      expect(admitted).toMatchObject({ state: 'history', addressed: [mentionId], roomId });
      expect(admitted[EXIT_CODE]).toBe(0);

      // The lease names the session's process, here the one --parent gives, so the runner can watch it after the listen returned.
      const say = (text: string) => writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(),
        { packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId, memberId: alex, text, at: Date.now() }, signature: '' }, targets: [], receipts: [] }]));
      say('@Wren one more thing');
      expect(await agentCli(['listen', '--room', roomId, '--until-addressed', '--parent', String(process.pid)])).toMatchObject({ state: 'addressed' });
      expect(readLease(agent.dir)).toMatchObject({ state: 'pickup', sessionProcess: { pid: process.pid, name: '--parent' } });
      // --no-session-check: no process is looked for, and none recorded.
      say('@Wren and this');
      expect(await agentCli(['listen', '--room', roomId, '--until-addressed', '--no-session-check'])).toMatchObject({ state: 'addressed' });
      expect(readLease(agent.dir)).toMatchObject({ state: 'pickup' });
      expect(readLease(agent.dir)).not.toHaveProperty('sessionProcess');
    });
  } finally {
    if (savedHb === undefined) delete process.env.MESHROOMS_LIVE_HEARTBEAT_MS; else process.env.MESHROOMS_LIVE_HEARTBEAT_MS = savedHb;
    server.stop(true);
    for (const fake of fakes) fake.kill();
  }
}, 90_000);
