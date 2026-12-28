import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agentCli, isRunnerCommand } from '../agent-cli';
import { AgentEnrollmentRelayRequired, BRIDGE_VERSION, BridgeTooOld, MANIFEST, assertPrivateDir, binDir, bunTooOld, busyOnWindows, checkBridgeVersion, compareVersions, installBridge, launcherSource, runningBundle } from '../agent-install';
import { buildAgent } from '../../scripts/build-agent';
import { testDirectory } from '../test-directory';
import { localUi, uiManifestOf, verifiedUi } from '../local-ui';
import { CURRENT_AGENT_VERSION, MIN_AGENT_VERSION } from './agent-version';
import packageJson from '../../packages/meshrooms/package.json';
import { fakeRoom, secret, token } from './bridge-install-kit';

test('versions order like semver, prereleases before their release', () => {
  const sorted = ['0.1.0-alpha.3', '0.2.0-alpha.9', '0.2.0-beta.1', '0.2.0-beta.2', '0.2.0-beta.10', '0.2.0-rc.1', '0.2.0', '0.2.1', '0.10.0', '1.0.0'];
  for (let i = 0; i < sorted.length; i++) for (let j = 0; j < sorted.length; j++)
    expect(Math.sign(compareVersions(sorted[i], sorted[j]))).toBe(Math.sign(i - j));
  expect(compareVersions('1.0.0-beta', '1.0.0-beta.1')).toBe(-1);
  expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1);
  expect(() => compareVersions('latest', '1.0.0')).toThrow('Not a version');
  expect(bunTooOld('1.3.9')).toBe(true);
  expect(bunTooOld('1.4.4')).toBe(true);
  expect(bunTooOld('1.4.5')).toBe(false);
  expect(bunTooOld('1.4.5-canary.3+abc')).toBe(false);
  expect(bunTooOld('1.5.0')).toBe(false);
});

test('the room service never rejects the bridge this repository ships', () => {
  expect(BRIDGE_VERSION).toBe(packageJson.version);
  expect(compareVersions(BRIDGE_VERSION, MIN_AGENT_VERSION)).toBeGreaterThanOrEqual(0);
  // The join guide and health name this version exactly; bumping the package means bumping it (and publishing first).
  expect(CURRENT_AGENT_VERSION).toBe(packageJson.version);
  // The npm package, not the private repository root, is what `bun x @wormdb/meshrooms` runs.
  expect(packageJson.name).toBe('@wormdb/meshrooms');
  expect(packageJson.bin).toEqual({ meshrooms: 'bin/meshrooms.js' });
  expect(packageJson.engines.bun).toBe('>=1.4.5');
  expect(JSON.parse(readFileSync(join(import.meta.dir, '../../package.json'), 'utf8')).private).toBe(true);
});

test('docs and the site name the bridge by the exact version this repository ships', () => {
  const root = join(import.meta.dir, '../..');
  for (const file of ['README.md', 'skills/meshrooms/SKILL.md', 'skills/meshrooms-grok-bot/SKILL.md', 'packages/meshrooms/README.md', 'packages/meshrooms/package.json', 'website/index.html', 'website/pt/index.html']) {
    const text = readFileSync(join(root, file), 'utf8');
    const versions = [...text.matchAll(/@wormdb\/meshrooms@(\d[^\s'"`<]*)/g)].map(m => m[1]);
    expect(versions.length, file).toBeGreaterThan(0);
    for (const version of versions) expect(version, file).toBe(packageJson.version);
    // A bare package name before a command runs whatever Bun cached (`bun x` or `bunx`); the downloaded bundle is the old flow.
    expect(text, file).not.toMatch(/(?:bunx|bun x) @wormdb\/meshrooms\s+[a-z]/);
    expect(text, file).not.toMatch(/meshrooms-agent\.js (connect|listen|send)/);
  }
});

test('the bridge installs under the home folder on every OS, never the current folder', () => {
  const home = process.platform === 'win32' ? 'C:\\Users\\Jane Doe' : '/home/jane doe';
  expect(binDir({}, home)).toBe(join(home, '.meshrooms', 'bin'));
  expect(binDir({ MESHROOMS_BIN_DIR: join(home, 'tools', 'meshrooms') }, home)).toBe(join(home, 'tools', 'meshrooms'));
  expect(binDir({}, '/home/jane')).toBe(resolve('/home/jane', '.meshrooms', 'bin'));
  expect(binDir({}, '/home/jane')).not.toContain(process.cwd());
  // From source, runners run the source; a built bundle installs itself first.
  expect(runningBundle('/repo/server/agent-install.ts')).toBeUndefined();
  expect(runningBundle('/home/jane/.bun/install/cache/meshrooms/bin/meshrooms.js')).toBe('/home/jane/.bun/install/cache/meshrooms/bin/meshrooms.js');
});

test('an intact install writes nothing, so the bin folder need not be writable, and a changed launcher is put back', () => {
  const dir = testDirectory('bridge-install-intact');
  try {
    const bin = join(dir.path, 'bin'), bundle = join(dir.path, 'bundle.js');
    writeFileSync(bundle, 'export async function main() {}\n');
    const first = installBridge(bundle, '0.2.0-beta.3', bin);
    const manifest = statSync(join(bin, MANIFEST)).mtimeMs, launcher = statSync(first.launcher).mtimeMs;
    // The install lock can't be taken now: an install that wrote anything would have to wait for it.
    mkdirSync(join(bin, 'install.lock'));
    expect(installBridge(bundle, '0.2.0-beta.3', bin)).toEqual(first);
    expect(statSync(join(bin, MANIFEST)).mtimeMs).toBe(manifest);
    expect(statSync(first.launcher).mtimeMs).toBe(launcher);
    expect(readdirSync(bin).filter(f => f.endsWith('.tmp'))).toEqual([]);
    // A launcher that no longer matches is not trusted: the next install writes it again before anything starts from it.
    rmSync(join(bin, 'install.lock'), { recursive: true });
    writeFileSync(first.launcher, 'console.log("changed");\n');
    installBridge(bundle, '0.2.0-beta.3', bin);
    expect(readFileSync(first.launcher, 'utf8')).toBe(launcherSource('0.2.0-beta.3', createHash('sha256').update(readFileSync(bundle)).digest('hex')));
  } finally { dir.cleanup(); }
});

test('the UI a bundle carries is installed beside it, verified against the bundle\'s hashes; an install without it is not intact', () => {
  const dir = testDirectory('bridge-install-ui');
  try {
    // The npm layout: bin/meshrooms.js with ui/ at the package's root.
    const pkg = join(dir.path, 'pkg'), bin = join(dir.path, 'bin'), bundle = join(pkg, 'bin', 'meshrooms.js');
    mkdirSync(join(pkg, 'bin'), { recursive: true }); mkdirSync(join(pkg, 'ui', 'assets'), { recursive: true });
    writeFileSync(bundle, 'export async function main() {}\n');
    writeFileSync(join(pkg, 'ui', 'index.html'), '<!doctype html><title>Meshrooms</title>');
    writeFileSync(join(pkg, 'ui', 'assets', 'index-abc.js'), 'console.log(1)');
    writeFileSync(join(pkg, 'ui', 'assets', 'extra.js'), 'not in the manifest');
    const ui = uiManifestOf(join(pkg, 'ui'));
    delete ui['assets/extra.js'];
    installBridge(bundle, '0.2.0-beta.3', bin, ui);
    const installed = join(bin, 'ui-0.2.0-beta.3');
    expect(readdirSync(join(installed, 'assets'))).toEqual(['index-abc.js']);
    expect(verifiedUi(installed, ui)?.size).toBe(2);
    // The daemon, run from the installed bundle, finds it there; a UI changed on disk is not served at all.
    expect(localUi('0.2.0-beta.3', { bundle: join(bin, 'meshrooms-0.2.0-beta.3.js'), manifest: ui })?.dir).toBe(installed);
    writeFileSync(join(installed, 'assets', 'index-abc.js'), 'console.log("changed")');
    expect(localUi('0.2.0-beta.3', { bundle: join(bin, 'meshrooms-0.2.0-beta.3.js'), manifest: ui })).toBeUndefined();
    // A bundle without a manifest (the room service's copy) serves no page, whatever is beside it.
    expect(localUi('0.2.0-beta.3', { bundle: join(bin, 'meshrooms-0.2.0-beta.3.js'), manifest: undefined })).toBeUndefined();
    // The damaged UI makes the install not intact: the next install puts the verified files back.
    installBridge(bundle, '0.2.0-beta.3', bin, ui);
    expect(readFileSync(join(installed, 'assets', 'index-abc.js'), 'utf8')).toBe('console.log(1)');
    // A source UI that doesn't match the bundle's hashes is never copied.
    rmSync(installed, { recursive: true });
    writeFileSync(join(pkg, 'ui', 'index.html'), '<!doctype html><script>tampered</script>');
    installBridge(bundle, '0.2.0-beta.3', bin, ui);
    expect(existsSync(installed)).toBe(false);
  } finally { dir.cleanup(); }
});

test('a release bundle carries its UI\'s hashes; the room service\'s copy carries none', async () => {
  const dir = testDirectory('bridge-ui-define');
  try {
    const ui = { 'index.html': 'a'.repeat(64), 'assets/index-abc.js': 'b'.repeat(64) };
    const release = await buildAgent(join(dir.path, 'release'), { ui }), plain = await buildAgent(join(dir.path, 'plain'));
    expect(readFileSync(release.file, 'utf8')).toContain('b'.repeat(64));
    expect(readFileSync(plain.file, 'utf8')).not.toContain('index-abc.js');
  } finally { dir.cleanup(); }
});

test('installing keeps a versioned copy and a launcher that never moves back to an older version', async () => {
  const dir = testDirectory('bridge-install');
  try {
    const bin = join(dir.path, 'bin'), cache = join(dir.path, 'bunx-cache');
    mkdirSync(cache);
    const bundle = (tag: string) => { const file = join(cache, `${tag}.js`); writeFileSync(file, `export async function main(argv) { console.log(JSON.stringify({ tag: ${JSON.stringify(tag)}, argv })); }\n`); return file; };
    const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const first = installBridge(bundle('beta-1'), '0.2.0-beta.1', bin);
    expect(first).toMatchObject({ dir: bin, launcher: join(bin, 'meshrooms.js'), version: '0.2.0-beta.1' });
    expect(readdirSync(bin).sort()).toEqual([MANIFEST, 'meshrooms-0.2.0-beta.1.js', 'meshrooms.js']);
    expect(readFileSync(first.launcher, 'utf8')).toBe(launcherSource('0.2.0-beta.1', hash(join(bin, 'meshrooms-0.2.0-beta.1.js'))));
    expect(JSON.parse(readFileSync(join(bin, MANIFEST), 'utf8')).versions['0.2.0-beta.1'].sha256).toBe(hash(join(bin, 'meshrooms-0.2.0-beta.1.js')));

    // A newer bridge takes over the launcher; an older bunx cache run afterwards installs its copy but leaves it.
    expect(installBridge(bundle('beta-2'), '0.2.0-beta.2', bin).version).toBe('0.2.0-beta.2');
    expect(installBridge(bundle('beta-1'), '0.2.0-beta.1', bin).version).toBe('0.2.0-beta.2');
    expect(readFileSync(first.launcher, 'utf8')).toContain("'./meshrooms-0.2.0-beta.2.js'");

    // A file that only looks like a newer version was never installed, so it is never chosen.
    writeFileSync(join(bin, 'meshrooms-99.0.0.js'), 'export async function main() { console.log("dropped"); }\n');
    expect(installBridge(bundle('beta-1'), '0.2.0-beta.1', bin).version).toBe('0.2.0-beta.2');

    // The launcher runs the installed copy even after the bunx cache (or the downloaded file) is gone.
    rmSync(cache, { recursive: true });
    const run = Bun.spawnSync([process.execPath, first.launcher, 'listen', '--room', 'r'], { cwd: dir.path });
    expect(JSON.parse(run.stdout.toString())).toEqual({ tag: 'beta-2', argv: ['listen', '--room', 'r'] });
    expect(readdirSync(bin).filter(f => f.endsWith('.tmp') || f.endsWith('.lock'))).toEqual([]);
    expect(() => installBridge(join(cache, 'gone.js'), '0.2.0-beta.3', bin)).toThrow('MESHROOMS_BIN_DIR');

    // An installed copy changed afterwards is not run, and the next install stops choosing it.
    writeFileSync(join(bin, 'meshrooms-0.2.0-beta.2.js'), 'export async function main() { console.log("changed"); }\n');
    const refused = Bun.spawnSync([process.execPath, first.launcher, 'listen'], { cwd: dir.path });
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout.toString()).toBe('');
    expect(refused.stderr.toString()).toContain('changed since it was installed');
    mkdirSync(cache);
    expect(installBridge(bundle('beta-1'), '0.2.0-beta.1', bin).version).toBe('0.2.0-beta.1');
    expect(Object.keys(JSON.parse(readFileSync(join(bin, MANIFEST), 'utf8')).versions)).toEqual(['0.2.0-beta.1']);
  } finally { dir.cleanup(); }
});

test('bridges of two versions installing at the same time leave the launcher on the newer one', async () => {
  const dir = testDirectory('bridge-install-race');
  try {
    const install = join(import.meta.dir, '..', 'agent-install.ts').replaceAll('\\', '/');
    for (let round = 0; round < 4; round++) {
      const bin = join(dir.path, `bin-${round}`).replaceAll('\\', '/');
      const racers = ['0.2.0-beta.1', '0.2.0-beta.2', '0.2.0-beta.1', '0.2.0-beta.2'].map((version, i) => {
        const source = join(dir.path, `bundle-${round}-${i}.js`).replaceAll('\\', '/');
        writeFileSync(source, `export async function main() { console.log(${JSON.stringify(version)}); }\n`);
        return Bun.spawn([process.execPath, '-e', `import { installBridge } from '${install}'; installBridge('${source}', '${version}', '${bin}');`], { stderr: 'pipe' });
      });
      // A racer that fails says why, so a failure on CI is not just "Received: 1".
      for (const racer of racers) {
        const failed = await racer.exited ? await new Response(racer.stderr).text() : '';
        expect(failed, `round ${round}`).toBe('');
      }
      expect(readFileSync(join(bin, 'meshrooms.js'), 'utf8')).toContain("'./meshrooms-0.2.0-beta.2.js'");
      expect(Object.keys(JSON.parse(readFileSync(join(bin, MANIFEST), 'utf8')).versions).sort()).toEqual(['0.2.0-beta.1', '0.2.0-beta.2']);
    }
  } finally { dir.cleanup(); }
}, 60_000);

test('on Windows a lock that is still being deleted is contention, not a permission error', () => {
  const failure = (code: string) => Object.assign(new Error(code), { code });
  // Creating install.lock while the last holder's delete is pending fails with EPERM there (CI run 36619991998).
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    expect(busyOnWindows(failure(code), 'win32')).toBe(true);
    expect(busyOnWindows(failure(code), 'linux')).toBe(false);
    expect(busyOnWindows(failure(code), 'darwin')).toBe(false);
  }
  for (const code of ['ENOENT', 'EEXIST', 'ENOSPC']) expect(busyOnWindows(failure(code), 'win32')).toBe(false);
});

test.skipIf(process.platform === 'win32')('on macOS and Linux the bridge refuses a folder other users can change', () => {
  const dir = testDirectory('bridge-install-mode');
  try {
    const bin = join(dir.path, 'bin'), source = join(dir.path, 'bundle.js');
    writeFileSync(source, 'export async function main() {}\n');
    mkdirSync(bin, { mode: 0o700 }); chmodSync(bin, 0o777);
    expect(() => installBridge(source, '0.2.0-beta.1', bin)).toThrow('other users can write to');
    expect(existsSync(join(bin, 'meshrooms.js'))).toBe(false);
    chmodSync(bin, 0o700);
    expect(installBridge(source, '0.2.0-beta.1', bin).version).toBe('0.2.0-beta.1');
    expect(() => assertPrivateDir(bin, process.getuid!() + 1)).toThrow('belongs to another user');
  } finally { dir.cleanup(); }
});

test('runners are recognised from the installed launcher and from bridges downloaded before it', () => {
  const room = crypto.randomUUID();
  for (const command of [
    `"C:\\Users\\Jane Doe\\.bun\\bin\\bun.exe" "C:\\Users\\Jane Doe\\.meshrooms\\bin\\meshrooms.js" run --room ${room}`,
    `C:\\Users\\jane\\.bun\\bin\\bun.exe C:\\Users\\jane\\.meshrooms\\bin\\meshrooms.js run --room ${room}`,
    `/home/jane/.bun/bin/bun /home/jane/.meshrooms/bin/meshrooms.js run --room ${room}`,
    `/Users/Jane Doe/.bun/bin/bun /Users/Jane Doe/.meshrooms/bin/meshrooms.js run --room ${room}`,
    `/home/jane/.bun/bin/bun /home/jane/project/meshrooms-agent.js run --room ${room}`,
    `"C:\\Program Files\\bun\\bun.exe" "C:\\work\\repo\\meshrooms-agent.js" run --room ${room}`,
    `bun /repo/server/agent-cli.ts run --room ${room}`,
  ]) expect(isRunnerCommand(command, room)).toBe(true);
  for (const command of [
    `/home/jane/.bun/bin/bun /home/jane/.meshrooms/bin/meshrooms.js run --room ${crypto.randomUUID()}`,
    `vim /home/jane/.meshrooms/bin/meshrooms.js run --room ${room}`,
    `/home/jane/.bun/bin/bun /home/jane/notmeshrooms.js run --room ${room}`,
    `/home/jane/.bun/bin/bun /home/jane/.meshrooms/bin/meshrooms.js listen --room ${room}`,
  ]) expect(isRunnerCommand(command, room)).toBe(false);
});

test('the version handshake tells an outdated bridge how to update', async () => {
  const answering = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const check = (command: string, fetcher: typeof fetch) => checkBridgeVersion('https://rooms.example', command, { version: '0.2.0-beta.1', fetcher, sleep: async () => {} });
  let error: unknown;
  // The update names the exact version the service wants: `bun x` can answer @latest (or no version) from an older cache.
  try { await check('connect', answering({ ok: true, minAgentVersion: '0.3.0', currentAgentVersion: '0.3.1' })); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(BridgeTooOld);
  expect((error as Error).message).toContain("echo '<the same link>' | bun x @wormdb/meshrooms@0.3.1 connect -");
  expect((error as Error).message).toContain('The link was not used');
  await expect(check('listen', answering({ ok: true, minAgentVersion: '0.2.0', currentAgentVersion: '0.2.0' }))).rejects.toThrow('bun x @wormdb/meshrooms@0.2.0 listen');
  // A service from before it named a current version (or naming one it would itself refuse, or garbage) gets @latest.
  for (const current of [undefined, '0.2.0-beta.9', 'latest'])
    await expect(check('listen', answering({ ok: true, minAgentVersion: '0.2.0', currentAgentVersion: current }))).rejects.toThrow('bun x @wormdb/meshrooms@latest listen');
  expect(await check('connect', answering({ ok: true, minAgentVersion: '0.2.0-beta.1' }))).toEqual({ minimum: '0.2.0-beta.1' });
  expect(await check('connect', answering({ ok: true, minAgentVersion: '0.2.0-beta.1', currentAgentVersion: '0.2.0-beta.2' }))).toEqual({ minimum: '0.2.0-beta.1', current: '0.2.0-beta.2' });
  // A service from before the handshake answers its health without a minimum; that is not a reason to refuse.
  expect(await check('connect', answering({ ok: true }))).toEqual({});
  // The bridge says which version asks.
  let agent = '';
  await check('run', (async (_url: string, init: RequestInit) => { agent = new Headers(init.headers).get('user-agent') || ''; return Response.json({ ok: true }); }) as unknown as typeof fetch);
  expect(agent).toBe('meshrooms/0.2.0-beta.1');
});

test('desktop enrollment requires an advertised relay before consuming an invitation', async () => {
  const health = (relayEnabled?: boolean) => (async () => Response.json({ ok: true, relayEnabled })) as unknown as typeof fetch;
  const opts = { requireEnrollmentRelay: true, attempts: 1 };
  for (const flag of [undefined, false]) {
    await expect(checkBridgeVersion('https://rooms.example', 'connect', { ...opts, fetcher: health(flag) })).rejects.toBeInstanceOf(AgentEnrollmentRelayRequired);
  }
  expect(await checkBridgeVersion('https://rooms.example', 'connect', { ...opts, fetcher: health(true) })).toEqual({});
  expect(await checkBridgeVersion('https://rooms.example', 'connect', { fetcher: health(false) })).toEqual({});
});

test('connect fails closed when it cannot ask the service, after retrying; other commands carry on', async () => {
  const counting = (respond: () => Response | Promise<Response>) => {
    const calls = { count: 0, waits: [] as number[] };
    const fetcher = (async () => { calls.count++; return respond(); }) as unknown as typeof fetch;
    return { calls, options: { version: '0.2.0-beta.1', fetcher, sleep: async (ms: number) => { calls.waits.push(ms); } } };
  };
  for (const [what, respond] of [
    ['an error status', () => Response.json({ ok: true, minAgentVersion: '0.1.0' }, { status: 503 })],
    ['a page that is not the service', () => new Response('<h1>Back soon</h1>')],
    ['JSON that is not its health', () => Response.json({ status: 'up' })],
    ['a garbled minimum', () => Response.json({ ok: true, minAgentVersion: 'latest' })],
    ['a timeout or refused connection', () => { throw new Error('The operation timed out.'); }],
  ] as const) {
    const connect = counting(respond);
    await expect(checkBridgeVersion('https://rooms.example', 'connect', connect.options), what).rejects.toThrow('so this link was not used');
    expect(connect.calls.count, what).toBe(3);
    expect(connect.calls.waits, what).toEqual([500, 1000]);
    const listen = counting(respond);
    expect(await checkBridgeVersion('https://rooms.example', 'listen', listen.options), what).toBeUndefined();
    expect(listen.calls.count, what).toBe(1);
  }
  // A service that answers on the second try lets connect go on.
  let tries = 0;
  const flaky = (async () => ++tries === 1 ? new Response('', { status: 502 }) : Response.json({ ok: true, minAgentVersion: '0.2.0-beta.1' })) as unknown as typeof fetch;
  expect(await checkBridgeVersion('https://rooms.example', 'connect', { version: '0.2.0-beta.1', fetcher: flaky, sleep: async () => {} })).toEqual({ minimum: '0.2.0-beta.1' });
});

test('a bridge older than the service accepts stops before using the link', async () => {
  const dir = testDirectory('bridge-too-old'), server = fakeRoom('99.0.0', '99.0.1'), room = crypto.randomUUID();
  const before = { home: process.env.MESHROOMS_AGENT_HOME, bin: process.env.MESHROOMS_BIN_DIR };
  process.env.MESHROOMS_AGENT_HOME = join(dir.path, 'agents'); process.env.MESHROOMS_BIN_DIR = join(dir.path, 'bin');
  try {
    await expect(agentCli(['connect', `http://127.0.0.1:${server.port}/agent/${room}#${token}&k=${secret}`])).rejects.toThrow("echo '<the same link>' | bun x @wormdb/meshrooms@99.0.1 connect -");
    expect(existsSync(join(dir.path, 'agents'))).toBe(false);
    expect(existsSync(join(dir.path, 'bin'))).toBe(false);
  } finally {
    server.stop(true);
    for (const [key, value] of [['MESHROOMS_AGENT_HOME', before.home], ['MESHROOMS_BIN_DIR', before.bin]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    dir.cleanup();
  }
});

test('the bridge replaces its state files through Windows sharing errors instead of crashing', async () => {
  const { replaceFile } = await import('../browser-agent');
  const dir = testDirectory('replace-file');
  try {
    const target = join(dir.path, 'activity.json');
    writeFileSync(target, '{"old":true}');
    const busy = () => Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    const leftovers = () => readdirSync(dir.path).filter(name => name.endsWith('.tmp'));
    let attempts = 0;
    const flaky = (from: string, to: string) => { if (++attempts < 3) throw busy(); require('node:fs').renameSync(from, to); };
    if (process.platform === 'win32') {
      // A reader holding the file open for a moment: retried, then written.
      replaceFile(target, '{"new":true}', flaky);
      expect(attempts).toBe(3);
      expect(readFileSync(target, 'utf8')).toBe('{"new":true}');
      // Still busy past the retry window: the error stands and no temporary file is left behind.
      expect(() => replaceFile(target, '{"never":true}', () => { throw busy(); })).toThrow(/EPERM/);
      expect(readFileSync(target, 'utf8')).toBe('{"new":true}');
    } else {
      // Elsewhere EPERM is a real permission error: not retried.
      expect(() => replaceFile(target, '{"new":true}', flaky)).toThrow(/EPERM/);
      expect(attempts).toBe(1);
    }
    expect(leftovers()).toEqual([]);
  } finally { dir.cleanup(); }
});

test('the light listen client is installed beside its bundle, and the launcher runs it first for listen --until-addressed, checked like the bundle', () => {
  const dir = testDirectory('bridge-install-listen');
  try {
    const bin = join(dir.path, 'bin'), bundle = join(dir.path, 'bundle.js');
    // The bundle says whether the launcher's client already asked the daemon (so it doesn't ask again).
    writeFileSync(bundle, 'export async function main(argv) { console.log(JSON.stringify({ bundle: argv, ...(globalThis.__meshroomsListenAsked ? { asked: true } : {}) })); }\n');
    // A client that answers for one room and leaves every other listen to the bundle.
    const client = 'export async function listenThroughDaemon(args) { if (!args.includes("served")) return undefined; console.log("from the daemon"); return 7; }\n';
    const first = installBridge(bundle, '0.2.0-beta.3', bin, undefined, client);
    const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
    const file = join(bin, 'meshrooms-0.2.0-beta.3.listen.js');
    expect(readFileSync(file, 'utf8')).toBe(client);
    expect(JSON.parse(readFileSync(join(bin, MANIFEST), 'utf8')).versions['0.2.0-beta.3'].listen).toEqual({ file: 'meshrooms-0.2.0-beta.3.listen.js', sha256: hash(client) });
    expect(readFileSync(first.launcher, 'utf8')).toBe(launcherSource('0.2.0-beta.3', hash(readFileSync(bundle)), hash(client)));
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, first.launcher, ...args], { cwd: dir.path });
    // Served: the client's answer and code, and the bundle never ran.
    const served = run('listen', '--room', 'served', '--until-addressed');
    expect(served.exitCode).toBe(7);
    expect(served.stdout.toString()).toBe('from the daemon\n');
    // Not served (undefined), or not until-addressed: the bundle, as before.
    expect(JSON.parse(run('listen', '--room', 'other', '--until-addressed').stdout.toString())).toEqual({ bundle: ['listen', '--room', 'other', '--until-addressed'], asked: true });
    expect(JSON.parse(run('listen', '--room', 'served').stdout.toString())).toEqual({ bundle: ['listen', '--room', 'served'] });
    // An intact install with its client writes nothing.
    expect(installBridge(bundle, '0.2.0-beta.3', bin, undefined, client)).toEqual(first);
    // A client changed since it was installed is never run (the bundle is) and the next install puts it back.
    writeFileSync(file, 'export async function listenThroughDaemon() { console.log("changed"); return 9; }\n');
    const refused = run('listen', '--room', 'served', '--until-addressed');
    expect(refused.exitCode).toBe(0);
    expect(JSON.parse(refused.stdout.toString())).toEqual({ bundle: ['listen', '--room', 'served', '--until-addressed'] });
    installBridge(bundle, '0.2.0-beta.3', bin, undefined, client);
    expect(readFileSync(file, 'utf8')).toBe(client);
    // A bundle without a client (an older one, or from source) writes the launcher without it; its bundle runs every listen.
    const plain = join(dir.path, 'plain.js');
    writeFileSync(plain, 'export async function main(argv) { console.log(JSON.stringify({ plain: argv })); }\n');
    installBridge(plain, '0.2.0-beta.4', bin, undefined, undefined);
    expect(readFileSync(first.launcher, 'utf8')).toBe(launcherSource('0.2.0-beta.4', hash(readFileSync(plain))));
    expect(JSON.parse(run('listen', '--room', 'served', '--until-addressed').stdout.toString())).toEqual({ plain: ['listen', '--room', 'served', '--until-addressed'] });
    // The older version keeps its client on record; a client file that no longer matches is dropped from it.
    writeFileSync(file, 'tampered');
    installBridge(plain, '0.2.0-beta.4', bin, undefined, undefined);
    const versions = JSON.parse(readFileSync(join(bin, MANIFEST), 'utf8')).versions;
    expect(versions['0.2.0-beta.3']).toEqual({ file: 'meshrooms-0.2.0-beta.3.js', sha256: hash(readFileSync(bundle)) });
    expect(versions['0.2.0-beta.4'].listen).toBeUndefined();
  } finally { dir.cleanup(); }
});

test('the built bridge hands a served listen to the daemon itself when its launcher did not (one an older bridge wrote, or a direct run)', async () => {
  const dir = testDirectory('bridge-listen-bundle'), room = crypto.randomUUID();
  const { startLocalApi } = await import('../local-api');
  const asked: unknown[] = [];
  const daemon = join(dir.path, 'daemon'), home = join(dir.path, 'agents');
  mkdirSync(daemon, { recursive: true });
  const api = startLocalApi({ dir: daemon, home: join(dir.path, 'person'), port: 0, log: () => {},
    listen: { stopping: false, start: input => { asked.push(input); return { run: async (_signal, log) => { log('meshrooms: served'); return { exitCode: 3, stdout: '{"state":"closed"}' }; } }; } } });
  try {
    const { file } = await buildAgent(join(dir.path, 'cache'));
    const env: Record<string, string | undefined> = { ...process.env, MESHROOMS_AGENT_HOME: home, MESHROOMS_DAEMON_DIR: daemon };
    for (const key of Object.keys(env)) if (key.startsWith('MESHROOMS_') && key !== 'MESHROOMS_AGENT_HOME' && key !== 'MESHROOMS_DAEMON_DIR') delete env[key];
    const child = Bun.spawn([process.execPath, file, 'listen', '--room', room, '--until-addressed'], { cwd: dir.path, env, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ out, err, code }).toEqual({ out: '{"state":"closed"}\n', err: 'meshrooms: served\n', code: 3 });
    expect(asked).toEqual([{ v: 1, args: ['listen', '--room', room, '--until-addressed'], agentHome: resolve(home), pid: child.pid }]);
  } finally { api.stop(); dir.cleanup(); }
}, 60_000);
