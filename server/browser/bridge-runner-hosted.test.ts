/** Many rooms' runners in one process (runner-host.ts): each runs the real bridge loop, and each stops on its own. */
import { expect, test } from 'bun:test';
import { runRunner, type RunnerDeps } from '../agent-cli';
import { runBridge } from '../browser-agent';
import { createRunnerHost, type HostedControl } from '../runner-host';
import { room, useTempDirs } from './bridge-runner-kit';

useTempDirs();

/** The deps the daemon gives a hosted runner, over a fake room service: no process exit, no signal traps. */
const hostedDeps = (control: HostedControl, pause: () => Promise<void>): RunnerDeps => ({
  check: async () => {},
  bridge: (agent, extra) => runBridge(agent, line => control.log(line), { ...extra, pause: async ms => { await pause(); await control.pause(Math.min(ms, 20)); } }),
  exit: control.exit, log: control.log, signal: control.signal,
});

test('two rooms run side by side in one host, stop one at a time, and a stop leaves the other polling', async () => {
  const lines = new Map<string, string[]>(), ended: string[] = [];
  const host = createRunnerHost({
    openLog: dir => ({ write: line => { lines.set(dir, [...lines.get(dir) ?? [], line]); }, close: () => {} }),
    onEnd: dir => { ended.push(dir); },
  });
  const one = room(), two = room();
  const signals = new Set<NodeJS.Signals>(['SIGINT', 'SIGTERM', process.platform === 'win32' ? 'SIGBREAK' : 'SIGHUP']);
  const trapped = () => [...signals].reduce((n, signal) => n + process.listenerCount(signal), 0);
  const before = trapped();
  const a = host.start(one.agent.dir, control => runRunner(one.agent, hostedDeps(control, one.pause)));
  const b = host.start(two.agent.dir, control => runRunner(two.agent, hostedDeps(control, two.pause)));
  await one.until(() => one.state.polls >= 3 && two.state.polls >= 3);
  // A hosted runner traps no process signals: the daemon's own decide how it ends.
  expect(trapped()).toBe(before);
  expect(lines.get(one.agent.dir)?.some(line => line.includes('bridge running as device'))).toBe(true);
  expect(lines.get(two.agent.dir)?.some(line => line.includes('bridge running as device'))).toBe(true);

  expect(await host.stop(one.agent.dir, 10_000)).toBe(true);
  expect(a.exit).toMatchObject({ code: 0, signal: 'stop' });
  expect(ended).toEqual([one.agent.dir]);
  const stoppedAt = one.state.polls, otherAt = two.state.polls;
  await two.until(() => two.state.polls >= otherAt + 3);
  // The stopped room is polled no more; the other one keeps going.
  expect(one.state.polls).toBe(stoppedAt);
  expect(b.exit).toBeUndefined();

  expect(await host.stopAll(10_000)).toBe(0);
  expect(b.exit).toMatchObject({ code: 0, signal: 'stop' });
  expect(host.size).toBe(0);
});

test('a room closed by its host ends only its own hosted runner, with the failure in its own log', async () => {
  const lines = new Map<string, string[]>();
  const host = createRunnerHost({ openLog: dir => ({ write: line => { lines.set(dir, [...lines.get(dir) ?? [], line]); }, close: () => {} }) });
  const closing = room(), staying = room();
  const a = host.start(closing.agent.dir, control => runRunner(closing.agent, hostedDeps(control, closing.pause)));
  host.start(staying.agent.dir, control => runRunner(staying.agent, hostedDeps(control, staying.pause)));
  await closing.until(() => closing.state.polls >= 2 && staying.state.polls >= 2);
  closing.state.closed = true;
  await closing.until(() => !!a.exit);
  expect(a.exit?.code).not.toBe(0);
  expect(lines.get(closing.agent.dir)?.join('\n')).toMatch(/closed by its host/);
  const at = staying.state.polls;
  await staying.until(() => staying.state.polls >= at + 3);
  expect(host.size).toBe(1);
  expect(await host.stopAll(10_000)).toBe(0);
});
