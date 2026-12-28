import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli, bindingsTable, listBindings, wakeGuard } from './agent-cli';
import { authorizeBinding, readBinding } from './agent-daemon';
import { harnessInvocation, wakeDir, WATCH_CONFIG, type WatchConfig } from './agent-watch';
import { BrowserAgent } from './browser-agent';
import {
  CODEX_DESKTOP_FALLBACK, CODEX_DESKTOP_FLAG, CODEX_DESKTOP_RISK, codexDeliveryChoice, deliveredConfig, deliveryFacts, effectiveDelivery,
} from './codex-delivery';

const clean: string[] = [];
afterEach(() => { for (const dir of clean.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'mr-codex-delivery-')); clean.push(dir); return dir; };
const thread = '0190a000-0000-7000-8000-00000000000b';

/** A room folder an earlier bridge bound, with the operator's environment for the CLI pointed at it. */
async function withRoom(run: (r: { home: string; roomId: string; agent: BrowserAgent }) => Promise<void>) {
  const home = temp(), roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, title: 'Launch', members: [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }], devices: [] }));
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  const saved = { agent: process.env.MESHROOMS_AGENT_HOME, registry: process.env.MESHROOMS_AGENT_REGISTRY, person: process.env.MESHROOMS_PERSON_HOME };
  process.env.MESHROOMS_AGENT_HOME = home;
  process.env.MESHROOMS_AGENT_REGISTRY = join(home, 'agent-homes.json');
  process.env.MESHROOMS_PERSON_HOME = join(home, 'person');
  try { await run({ home, roomId, agent }); }
  finally {
    for (const [key, value] of [['MESHROOMS_AGENT_HOME', saved.agent], ['MESHROOMS_AGENT_REGISTRY', saved.registry], ['MESHROOMS_PERSON_HOME', saved.person]] as const)
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
const config = (dir: string, fields: Partial<WatchConfig> = {}): WatchConfig => ({ roomId: crypto.randomUUID(), harness: 'codex', session: thread, generation: 'gen-1', cwd: join(dir, 'project'),
  maxWakesPerHour: 20, maxAgentWakesPerHour: 40, runTimeoutMinutes: 10, allowTools: [], launcher: join(dir, 'meshrooms.js'), agentHome: dir, binDir: dir, roomDir: dir, ...fields });

test('headless is the default on every platform; only --codex-delivery desktop with the flag gives desktop, and never on Windows', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    // No flag, and an Agent apps preference for either mode: headless. A preference for desktop is said, never applied.
    expect(codexDeliveryChoice({}, {}, platform)).toEqual({ delivery: 'headless' });
    expect(codexDeliveryChoice({}, { codexDelivery: 'headless' }, platform)).toEqual({ delivery: 'headless' });
    expect(codexDeliveryChoice({}, { codexDelivery: 'desktop' }, platform)).toMatchObject({ delivery: 'headless', note: expect.stringContaining(CODEX_DESKTOP_FLAG) });
    expect(codexDeliveryChoice({ '--codex-delivery': 'headless' }, { codexDelivery: 'desktop' }, platform)).toEqual({ delivery: 'headless' });
    expect(() => codexDeliveryChoice({ '--codex-delivery': 'automatic' }, {}, platform)).toThrow('Use --codex-delivery desktop or headless.');
    expect(() => codexDeliveryChoice({ [CODEX_DESKTOP_FLAG]: 'true' }, {}, platform)).toThrow(`${CODEX_DESKTOP_FLAG} is for --codex-delivery desktop.`);
    expect(() => codexDeliveryChoice({ '--codex-delivery': 'headless', [CODEX_DESKTOP_FLAG]: 'true' }, {}, platform)).toThrow('is for --codex-delivery desktop');
  }
  for (const platform of ['darwin', 'linux'] as const) {
    expect(() => codexDeliveryChoice({ '--codex-delivery': 'desktop' }, { codexDelivery: 'desktop' }, platform))
      .toThrow(`${CODEX_DESKTOP_RISK} To bind it anyway, run the same command with ${CODEX_DESKTOP_FLAG}.`);
    expect(codexDeliveryChoice({ '--codex-delivery': 'desktop', [CODEX_DESKTOP_FLAG]: 'true' }, {}, platform)).toEqual({ delivery: 'desktop', unsandboxedDesktop: true });
  }
  expect(() => codexDeliveryChoice({ '--codex-delivery': 'desktop', [CODEX_DESKTOP_FLAG]: 'true' }, {}, 'win32')).toThrow('not yet supported on Windows');
  expect(CODEX_DESKTOP_RISK).toContain('not sandboxed');
});

test('a binding that names desktop delivery no one chose runs headless in the room\'s wake folder; a chosen one stays desktop', () => {
  const dir = temp(), located: NodeJS.Platform[] = [];
  const locate = (platform: NodeJS.Platform) => { located.push(platform); return join(dir, 'Codex.app', 'codex'); };
  const old = config(dir, { codexDelivery: 'desktop' });
  const ran = deliveredConfig(old, 'darwin', locate);
  expect(ran).toMatchObject({ codexDelivery: 'headless', cwd: wakeDir(old), program: join(dir, 'Codex.app', 'codex'), session: thread, generation: 'gen-1' });
  expect(located).toEqual(['darwin']);
  expect(old.codexDelivery).toBe('desktop');
  // A recorded program is kept; none found leaves it to the wake, which looks on PATH.
  expect(deliveredConfig({ ...old, program: '/opt/codex' }, 'darwin', () => undefined).program).toBe('/opt/codex');
  expect(deliveredConfig(old, 'linux', () => undefined).program).toBeUndefined();
  // It wakes as any headless Codex binding does: resume of the bound thread under the bridge's own profile.
  const invocation = harnessInvocation(ran, 'prompt', join(dir, 'prompt'), name => ({ file: name, prefix: [] }));
  expect(invocation.args.slice(0, 3)).toEqual(['exec', 'resume', thread]);
  expect(invocation.args).toContain('permissions.meshrooms_wake.network.enabled=false');
  expect(() => harnessInvocation(old, 'prompt', join(dir, 'prompt'))).toThrow('never launch');
  // Chosen desktop, headless and other harnesses are run as recorded.
  const chosen = config(dir, { codexDelivery: 'desktop', unsandboxedDesktop: true });
  for (const kept of [chosen, config(dir, { codexDelivery: 'headless' }), config(dir), config(dir, { harness: 'claude' })]) expect(deliveredConfig(kept, 'darwin', locate)).toBe(kept);
  expect(effectiveDelivery(old)).toBe('headless');
  expect(effectiveDelivery(chosen)).toBe('desktop');
  expect(effectiveDelivery(config(dir, { harness: 'claude' }))).toBeUndefined();
  expect(deliveryFacts(old)).toEqual({ codexDelivery: 'headless', notice: CODEX_DESKTOP_FALLBACK });
  expect(deliveryFacts(chosen)).toEqual({ codexDelivery: 'desktop', risk: CODEX_DESKTOP_RISK });
  expect(deliveryFacts(config(dir))).toEqual({ codexDelivery: 'headless' });
});

test('the choice can not be made from a wake or by editing the binding: a wake may not bind, and adding it to watch.json leaves the binding untrusted', () => {
  const env = { MESHROOMS_WAKE_ROOM: 'room-1', MESHROOMS_WAKE_DIR: join(temp(), 'wake') };
  for (const command of ['bind', 'watch']) expect(() => wakeGuard(command, { '--room': 'room-1', '--harness': 'codex', '--codex-delivery': 'desktop', [CODEX_DESKTOP_FLAG]: 'true' }, [], env))
    .toThrow("isn't available to an agent the room watcher woke");
  const dir = temp(), trust = join(dir, 'daemon'), old = { ...config(dir, { codexDelivery: 'desktop' }), enabled: true };
  writeFileSync(join(dir, WATCH_CONFIG), JSON.stringify(old)); authorizeBinding(dir, old, trust);
  expect(readBinding(dir, trust)).toMatchObject({ enabled: true });
  writeFileSync(join(dir, WATCH_CONFIG), JSON.stringify({ ...old, unsandboxedDesktop: true }));
  expect(readBinding(dir, trust)).toMatchObject({ enabled: false, untrusted: true });
});

test('bind refuses desktop delivery without the flag, and the flag anywhere else', async () => {
  await withRoom(async ({ roomId, agent }) => {
    const watch = (...args: string[]) => agentCli(['watch', '--room', roomId, ...args]);
    await expect(watch('--harness', 'codex', '--codex-delivery', 'desktop', '--session', thread))
      .rejects.toThrow(process.platform === 'win32' ? 'not yet supported on Windows' : `To bind it anyway, run the same command with ${CODEX_DESKTOP_FLAG}.`);
    await expect(watch('--harness', 'codex', '--codex-delivery', 'headless', '--session', thread, CODEX_DESKTOP_FLAG)).rejects.toThrow(`${CODEX_DESKTOP_FLAG} is for --codex-delivery desktop`);
    await expect(watch('--harness', 'exec', '--command', 'x {prompt_file}', CODEX_DESKTOP_FLAG)).rejects.toThrow(`${CODEX_DESKTOP_FLAG} is for Codex`);
    expect(existsSync(join(agent.dir, WATCH_CONFIG))).toBe(false);
  });
});

// Desktop delivery is refused on Windows before anything is written (above); elsewhere it binds with the flag.
test.skipIf(process.platform === 'win32')('bind with the flag records the choice in the binding, and watch-status and bindings say it is not sandboxed', async () => {
  await withRoom(async ({ roomId, agent }) => {
    const bound = await agentCli(['watch', '--room', roomId, '--harness', 'codex', '--codex-delivery', 'desktop', CODEX_DESKTOP_FLAG, '--session', thread]) as Record<string, any>;
    try {
      expect(bound).toMatchObject({ watching: true, delivery: 'desktop', risk: CODEX_DESKTOP_RISK, permissions: { sandboxed: false } });
      expect(JSON.parse(readFileSync(join(agent.dir, WATCH_CONFIG), 'utf8'))).toMatchObject({ codexDelivery: 'desktop', unsandboxedDesktop: true });
      expect(await agentCli(['watch-status', '--room', roomId])).toMatchObject({ wakes: 'on', codexDelivery: 'desktop', risk: CODEX_DESKTOP_RISK });
      const row = listBindings().bindings.find(b => b.roomId === roomId);
      expect(row).toMatchObject({ codexDelivery: 'desktop', risk: CODEX_DESKTOP_RISK });
    } finally {
      await agentCli(['watch-stop', '--room', roomId]).catch(() => {});
      if (typeof bound.pid === 'number') try { process.kill(bound.pid); } catch { /* Already stopped. */ }
    }
  });
}, 30_000);

test('upgrade: a desktop binding made before the choice stays on, runs headless, and watch-status and bindings say how to choose desktop again', async () => {
  await withRoom(async ({ home, roomId, agent }) => {
    // What an earlier bridge's `bind` wrote and authorised on a Mac: desktop by default, in the thread's project folder.
    const earlier = { ...config(home, { roomId, roomDir: agent.dir, codexDelivery: 'desktop' }), enabled: true };
    writeFileSync(join(agent.dir, WATCH_CONFIG), JSON.stringify(earlier));
    authorizeBinding(agent.dir, earlier);
    const binding = readBinding(agent.dir)!;
    // Not turned off: its wakes still happen, headless, from the room's wake folder.
    expect(binding.enabled).toBe(true);
    expect(deliveredConfig(binding.config)).toMatchObject({ codexDelivery: 'headless', cwd: wakeDir(earlier) });
    const status = await agentCli(['watch-status', '--room', roomId]) as Record<string, unknown>;
    expect(status).toMatchObject({ wakes: 'on', harness: 'codex', codexDelivery: 'headless', notice: CODEX_DESKTOP_FALLBACK, workingFolder: wakeDir(earlier) });
    expect(status.risk).toBeUndefined();
    const list = listBindings(), row = list.bindings.find(b => b.roomId === roomId);
    expect(row).toMatchObject({ codexDelivery: 'headless', notice: CODEX_DESKTOP_FALLBACK });
    expect(bindingsTable({ ...list, bindings: [row!] })).toContain(`\n          notice: ${CODEX_DESKTOP_FALLBACK}`);
    // The daemon's answer to the app (agent-cli.ts appAnswers) leaves out whether work waits: the same row otherwise.
    expect(row!.pending).toMatchObject({ now: false });
    const quick = listBindings(Date.now(), undefined, { pending: false }).bindings.find(b => b.roomId === roomId)!;
    expect(quick.pending).toEqual({ ...(row!.pending as object), now: null });
    expect({ ...quick, pending: undefined }).toEqual({ ...row!, pending: undefined });
    expect(CODEX_DESKTOP_FALLBACK).toContain(`--codex-delivery desktop ${CODEX_DESKTOP_FLAG}`);
    // The binding file itself is left as the operator authorised it.
    expect(JSON.parse(readFileSync(join(agent.dir, WATCH_CONFIG), 'utf8'))).toEqual(earlier);
  });
});
