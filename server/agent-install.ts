/**
 * Where the agent bridge lives on this machine, and whether the room service still accepts it.
 *
 * `bunx @wormdb/meshrooms@<version> connect` runs the bridge from bunx's cache, and the old flow ran it from a file downloaded into the
 * current folder (usually the user's repository). Background runners outlive both, so the bridge copies itself into
 * ~/.meshrooms/bin (%USERPROFILE%\.meshrooms\bin on Windows) as meshrooms-<version>.js plus a stable launcher,
 * meshrooms.js, and runners always start from the launcher. Nothing is written into the current folder.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { version as packageVersion } from '../packages/meshrooms/package.json';
import { bundledUiManifest, uiFolders, verifiedUi, type UiManifest } from './local-ui';
import { compareVersions, isVersion } from '../src/browser/versions';

/**
 * The light client for `listen --until-addressed` (listen-client.ts) this bundle carries, built into it by
 * scripts/build-agent.ts: installed beside the bundle, and the launcher runs it before the bundle. None from source.
 */
declare const __MESHROOMS_LISTEN_CLIENT__: string | undefined;
export const listenClientCode = (): string | undefined => typeof __MESHROOMS_LISTEN_CLIENT__ === 'string' ? __MESHROOMS_LISTEN_CLIENT__ : undefined;
export const listenClientFile = (version: string) => `meshrooms-${version}.listen.js`;
/** Set by the launcher once its client asked the daemon, so the bundle it runs next doesn't ask again (agent-cli.ts main). */
export const LISTEN_ASKED = '__meshroomsListenAsked';
/** Desktop-only prerelease builds can advance runners independently between npm releases. */
declare const __MESHROOMS_DESKTOP_BRIDGE__: string | undefined;
export const isDesktopBridgeBuild = (): boolean => typeof __MESHROOMS_DESKTOP_BRIDGE__ === 'string';
export const BRIDGE_VERSION: string = typeof __MESHROOMS_DESKTOP_BRIDGE__ === 'string' ? __MESHROOMS_DESKTOP_BRIDGE__ : packageVersion;
/** The oldest Bun the bridge is tested on (the repository's pinned Bun); packages/meshrooms declares the same in engines. */
export const MIN_BUN_VERSION = '1.4.5';
export const LAUNCHER = 'meshrooms.js';

/** ~/.meshrooms/bin, or MESHROOMS_BIN_DIR. It holds bridge code only; agents' keys and messages stay in MESHROOMS_AGENT_HOME. */
export function binDir(env: Record<string, string | undefined> = process.env, home = homedir()) {
  return resolve(env.MESHROOMS_BIN_DIR || join(home, '.meshrooms', 'bin'));
}

export { compareVersions, isVersion } from '../src/browser/versions';
/** Bun reports versions like 1.4.5 or 1.4.5-canary.1+abc; only the release part is compared. */
export function bunTooOld(version: string, minimum = MIN_BUN_VERSION) {
  const release = /^(\d+\.\d+\.\d+)/.exec(version)?.[1];
  return !!release && compareVersions(release, minimum) < 0;
}

/**
 * How to run the bridge through `bun x`: always with an exact version. For a bare `@wormdb/meshrooms`, Bun runs the copy
 * it cached (under the name `@latest`) for up to a day without asking the registry, so an agent that once ran an older
 * version keeps getting it. `@latest` is the fallback when no version is known (a service from before it reported one).
 * `bun x`, not `bunx`: some machines have only the `bun` binary, and a box's `bunx` can be a shim that fails with
 * `File not found`. Where `bunx` exists it is the same command, and the docs print the same `bun x` form.
 */
export const bunXCommand = (version?: string) => `bun x @wormdb/meshrooms@${version && isVersion(version) ? version : 'latest'}`;

export class BridgeTooOld extends Error {
  constructor(readonly version: string, readonly minimum: string, command: string, readonly current?: string) {
    super(`This Meshrooms bridge is ${version}, and the room service needs ${minimum} or newer. `
      + (command === 'connect' ? 'The link was not used. ' : '')
      + `Run the same command with the ${current ? 'current' : 'latest'} bridge: ${command === 'connect' ? `echo '<the same link>' | ${bunXCommand(current)} connect -` : `${bunXCommand(current)} ${command} ...`}`);
  }
}

/** What the room service says about bridges: the oldest it accepts, and the one it tells agents to run. */
export type BridgeVersions = { minimum?: string; current?: string };
export class AgentEnrollmentRelayRequired extends Error {
  readonly status = 409;
  readonly code = 'agent-enrollment-relay-required';
  constructor() { super('Adding an agent from the desktop app requires the room service’s encrypted relay. Ask the server administrator to enable MESHROOMS_RELAY_ENABLED and configure MESHROOMS_RELAY_SECRET, then try again.'); }
}

type HealthAnswer = ({ answered: true; relayEnabled: boolean } & BridgeVersions) | { answered: false; reason: string };
async function askHealth(origin: string, version: string, fetcher: typeof fetch): Promise<HealthAnswer> {
  try {
    const response = await fetcher(`${origin}/api/lobby/health`, { redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Accept: 'application/json', 'User-Agent': `meshrooms/${version}` } });
    if (!response.ok) return { answered: false, reason: `the service answered ${response.status}` };
    const body = await response.json().catch(() => undefined) as { ok?: unknown; minAgentVersion?: unknown; currentAgentVersion?: unknown; relayEnabled?: unknown } | undefined;
    // Only the room service's own health answer counts; a proxy or maintenance page can answer 200 with something else.
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') return { answered: false, reason: 'the answer was not the room service\'s' };
    // Services from before 0.2.0-beta.2 don't name a current version; one that isn't a version is ignored, not trusted.
    const current = isVersion(body.currentAgentVersion) ? { current: body.currentAgentVersion } : {};
    const relayEnabled = body.relayEnabled === true;
    if (body.minAgentVersion === undefined) return { answered: true, relayEnabled, ...current }; // A service from before the handshake.
    if (!isVersion(body.minAgentVersion)) return { answered: false, reason: 'the service named no valid minimum version' };
    return { answered: true, relayEnabled, minimum: body.minAgentVersion, ...current };
  } catch (error) { return { answered: false, reason: error instanceof Error ? error.message : String(error) }; }
}

export type VersionCheck = { requireEnrollmentRelay?: boolean; version?: string; fetcher?: typeof fetch; attempts?: number; sleep?: (ms: number) => Promise<unknown> };
/**
 * Asks the room service which bridge versions it still accepts (`minAgentVersion` in /api/lobby/health) and throws
 * BridgeTooOld when this one is older. `connect` uses up a one-time link and can't be undone, so for it the check
 * fails closed: it retries a few times, then refuses without using the link. Other commands carry on when the service
 * can't be asked (the room commands that follow fail on their own); a service from before the handshake is accepted.
 * Returns what the service said (nothing when it couldn't be asked), so hints can name the version it wants.
 */
export async function checkBridgeVersion(origin: string, command: string, options: VersionCheck = {}): Promise<BridgeVersions | undefined> {
  const { version = BRIDGE_VERSION, fetcher = fetch, sleep = Bun.sleep } = options;
  const strict = command === 'connect', attempts = strict ? Math.max(1, options.attempts ?? 3) : 1;
  let answer: HealthAnswer = { answered: false, reason: 'not asked' };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await sleep(500 * 2 ** (attempt - 1));
    answer = await askHealth(origin, version, fetcher);
    if (answer.answered) break;
  }
  if (!answer.answered) {
    if (!strict) return undefined;
    throw new Error(`Couldn't ask ${origin} which bridge versions it accepts (${answer.reason}), so this link was not used. `
      + 'Check the connection and run the same connect again.');
  }
  // Only a current version that the service itself accepts is worth suggesting.
  const current = answer.current && (!answer.minimum || compareVersions(answer.current, answer.minimum) >= 0) ? answer.current : undefined;
  if (answer.minimum && compareVersions(version, answer.minimum) < 0) throw new BridgeTooOld(version, answer.minimum, command, current);
  if (options.requireEnrollmentRelay && !answer.relayEnabled) throw new AgentEnrollmentRelayRequired();
  return { ...(answer.minimum ? { minimum: answer.minimum } : {}), ...(current ? { current } : {}) };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/**
 * The launcher runs one installed version, after checking it still has the hash recorded when it was installed.
 * Background runners start from this file, never the bunx cache. With that version's light listen client (`listen`,
 * its hash), `listen --until-addressed` tries it first, checked the same way: while the daemon serves listens it waits
 * there, and the bundle is never loaded (listen-client.ts). Whatever the client can't do, the bundle does, as before.
 */
export const launcherSource = (version: string, hash: string, listen?: string) => '#!/usr/bin/env bun\n'
  + '// Written by the Meshrooms bridge (npm package "@wormdb/meshrooms"). Runs the newest installed version below.\n'
  + "import { createHash } from 'node:crypto';\nimport { readFileSync } from 'node:fs';\n"
  + (listen ? '// listen --until-addressed: while the daemon serves listens it waits there, and this process only holds the request.\n'
    + "if (process.argv[2] === 'listen' && process.argv.includes('--until-addressed')) {\n"
    + `  const client = new URL('./${listenClientFile(version)}', import.meta.url);\n`
    + '  let code;\n'
    + `  try { if (createHash('sha256').update(readFileSync(client)).digest('hex') === '${listen}') { code = await (await import(client.href)).listenThroughDaemon(process.argv.slice(2)); globalThis.${LISTEN_ASKED} = true; } } catch {}\n`
    + '  if (code !== undefined) process.exit(code);\n}\n' : '')
  + `const file = new URL('./meshrooms-${version}.js', import.meta.url);\n`
  + `if (createHash('sha256').update(readFileSync(file)).digest('hex') !== '${hash}') {\n`
  + `  console.error('The installed Meshrooms bridge ${version} changed since it was installed, so it was not run. Run ${bunXCommand(version)} connect with a new link to reinstall it.');\n`
  + '  process.exit(1);\n}\n'
  + 'const { main } = await import(file.href);\nawait main(process.argv.slice(2));\n';

export const MANIFEST = 'installed.json';
/** Each installed version: its bundle, and its light listen client when it carries one. */
type ManifestEntry = { file: string; sha256: string; listen?: { file: string; sha256: string } };
type Manifest = { versions: Record<string, ManifestEntry> };
function readManifest(dir: string): Manifest {
  try {
    const value = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
    if (value && typeof value.versions === 'object') return value;
  } catch { /* None yet, or unreadable: start over. */ }
  return { versions: {} };
}

/** Writes whole files only: a runner starting at the same moment never reads a half-written one. */
function writeAtomic(path: string, content: string | Uint8Array, mode = 0o644) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { mode });
  // Windows refuses to replace a file for a moment while a scanner or a starting runner has it open.
  try { whileBusy(() => renameSync(temporary, path)); } catch (error) {
    try { whileBusy(() => rmSync(temporary, { force: true }), 500); } catch { /* Never mask the rename error. */ }
    throw error;
  }
}

/** On macOS and Linux, code in the folder runs as this user, so nobody else may be able to change it. */
export function assertPrivateDir(dir: string, uid = process.getuid?.()) {
  if (process.platform === 'win32' || uid === undefined) return;
  const found = statSync(dir);
  if (found.uid !== uid) throw new Error(`${dir} belongs to another user. Use a folder of your own (set MESHROOMS_BIN_DIR)`);
  if (found.mode & 0o022) throw new Error(`other users can write to ${dir}. Run chmod go-w '${dir}'`);
}

const code = (error: unknown) => (error as { code?: string }).code;
/**
 * On Windows a file that another process is deleting, or that a scanner holds open, refuses to be created, replaced or
 * removed for a moment: the call fails with EPERM, EACCES or EBUSY rather than EEXIST. There, those codes mean "busy,
 * try again"; elsewhere they are real permission errors.
 */
export const busyOnWindows = (error: unknown, platform = process.platform) =>
  platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(code(error) ?? '');
/** Retries `action` while Windows reports the file busy, for up to `ms`; then the last error stands. */
export function whileBusy<T>(action: () => T, ms = 2_000, platform = process.platform): T {
  const deadline = Date.now() + ms;
  while (true) {
    try { return action(); } catch (error) { if (!busyOnWindows(error, platform) || Date.now() > deadline) throw error; }
    Bun.sleepSync(10);
  }
}

/**
 * One install at a time per folder, so two bridges of different versions can't leave the launcher on the older one.
 * On Windows the lock the last holder just removed can still be "delete pending": creating it then fails with EPERM
 * instead of EEXIST, which is contention like EEXIST, not a reason to give up.
 */
function withInstallLock<T>(dir: string, work: () => T): T {
  const lock = join(dir, 'install.lock'), deadline = Date.now() + 10_000;
  while (true) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); break; }
    catch (error) {
      if (code(error) !== 'EEXIST' && !busyOnWindows(error)) throw error;
      // An install takes milliseconds; a lock this old was left by a crash.
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > 30_000; } catch { /* Released meanwhile: try again. */ }
      if (stale) try { rmSync(lock, { force: true }); continue; } catch { /* Someone else is removing it. */ }
      if (Date.now() > deadline) throw code(error) === 'EEXIST' ? new Error(`another install holds ${lock}`) : error;
      Bun.sleepSync(25);
    }
  }
  try { return work(); } finally {
    // The work is done: failing to remove the lock mustn't fail the install. A lock left behind goes stale.
    try { whileBusy(() => rmSync(lock, { force: true })); } catch { /* Left behind. */ }
  }
}

/**
 * The UI a bridge bundle carries (see server/local-ui.ts), as it should be installed beside it: every file its manifest
 * lists, verified, from the first of its UI folders that has them all. Undefined when the bundle has no manifest or
 * nothing beside it verifies (the room service's copy, an older package): that bridge serves no local page.
 */
function carriedUi(source: string, version: string, manifest: UiManifest | undefined) {
  if (!manifest) return undefined;
  for (const folder of uiFolders(source, version)) { const files = verifiedUi(folder, manifest); if (files) return { folder, files }; }
  return undefined;
}
/** Writes the UI's verified files into `dir/ui-<version>`, replacing whatever was there; the daemon verifies them again. */
function installUi(dir: string, version: string, ui: { folder: string; files: Map<string, Uint8Array> }) {
  const target = join(dir, `ui-${version}`);
  if (resolve(ui.folder) === resolve(target)) return;
  const staging = join(dir, `.ui-${version}.${process.pid}.${randomUUID()}`);
  try {
    for (const [rel, bytes] of ui.files) { const path = join(staging, ...rel.split('/')); mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 }); writeFileSync(path, bytes, { mode: 0o644 }); }
    whileBusy(() => rmSync(target, { recursive: true, force: true }));
    whileBusy(() => renameSync(staging, target));
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

/**
 * Copies the running bundle into `dir` as meshrooms-<version>.js, records its hash in installed.json, and points the
 * launcher at the newest recorded version whose file still has its recorded hash. Files that merely look like a
 * version are ignored, and an older bunx cache never moves runners back to an older version. The UI the bundle carries
 * goes beside it as ui-<version>, file by file and verified against the hashes compiled into the bundle (`ui`), since
 * the daemon runs from this folder, not from wherever the bundle came from. The light listen client it carries (`listen`)
 * goes beside it as meshrooms-<version>.listen.js, with its hash in installed.json and in the launcher.
 */
export function installBridge(source: string, version = BRIDGE_VERSION, dir = binDir(), ui: UiManifest | undefined = bundledUiManifest(), listen = listenClientCode()) {
  return installBridgeCore(source, version, dir, ui, listen);
}

/**
 * Installs an external bundle (such as one extracted from a verified auto-update tarball) into `dir` without inheriting
 * the currently running process's compiled-in UI manifest or light listen client.
 */
export function installBridgeBundle(
  source: string,
  version: string,
  dir = binDir(),
  options: { ui?: UiManifest; listen?: string } = {},
) {
  return installBridgeCore(source, version, dir, options.ui, options.listen);
}

/** Snapshot of launcher + manifest in `dir` so a failed auto-update restart can roll back cleanly under the install lock. */
export type BridgeInstallSnapshot = { launcher?: string; manifest?: string };
export function snapshotBridgeInstall(dir = binDir()): BridgeInstallSnapshot {
  const read = (name: string) => { try { return readFileSync(join(dir, name), 'utf8'); } catch { return undefined; } };
  return { launcher: read(LAUNCHER), manifest: read(MANIFEST) };
}
export function restoreBridgeInstall(dir: string, snapshot: BridgeInstallSnapshot) {
  if (!existsSync(dir)) return;
  assertPrivateDir(dir);
  withInstallLock(dir, () => {
    const manifestPath = join(dir, MANIFEST), launcherPath = join(dir, LAUNCHER);
    if (snapshot.manifest !== undefined) writeAtomic(manifestPath, snapshot.manifest);
    else try { whileBusy(() => rmSync(manifestPath, { force: true })); } catch { /* Best effort. */ }
    if (snapshot.launcher !== undefined) writeAtomic(launcherPath, snapshot.launcher, 0o755);
    else try { whileBusy(() => rmSync(launcherPath, { force: true })); } catch { /* Best effort. */ }
  });
}

function installBridgeCore(source: string, version: string, dir: string, ui: UiManifest | undefined, listen: string | undefined) {
  if (!isVersion(version)) throw new Error(`Not a version: ${version}`);
  const intact = intactInstall(source, version, dir, ui, listen);
  if (intact) return intact;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertPrivateDir(dir);
    const code = readFileSync(source), hash = sha256(code), file = `meshrooms-${version}.js`;
    return withInstallLock(dir, () => {
      const versioned = join(dir, file);
      if (!existsSync(versioned) || sha256(readFileSync(versioned)) !== hash) writeAtomic(versioned, code);
      const carried = carriedUi(source, version, ui);
      if (carried) installUi(dir, version, carried);
      let client: ManifestEntry['listen'];
      if (listen !== undefined) {
        client = { file: listenClientFile(version), sha256: sha256(Buffer.from(listen)) };
        const path = join(dir, client.file);
        if (!existsSync(path) || sha256(readFileSync(path)) !== client.sha256) writeAtomic(path, listen);
      }
      const manifest = readManifest(dir);
      manifest.versions[version] = { file, sha256: hash, ...(client ? { listen: client } : {}) };
      // A client changed since it was installed is dropped (its version runs the bundle for every listen); its bundle stays.
      const intact = Object.entries(manifest.versions).filter(([v, entry]) => bundleIntact(dir, v, entry))
        .map(([v, { listen: own, ...entry }]): [string, ManifestEntry] => [v, own && listenIntact(dir, v, own) ? { ...entry, listen: own } : entry]);
      manifest.versions = Object.fromEntries(intact);
      writeAtomic(join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
      const [newest, entry] = intact.reduce((best, next) => compareVersions(next[0], best[0]) > 0 ? next : best);
      const launcher = join(dir, LAUNCHER), wanted = launcherSource(newest, entry.sha256, entry.listen?.sha256);
      if (!existsSync(launcher) || readFileSync(launcher, 'utf8') !== wanted) writeAtomic(launcher, wanted, 0o755);
      return { dir, launcher, version: newest, installed: versioned };
    });
  } catch (error) {
    throw new Error(`Couldn't install the Meshrooms bridge into ${dir}: ${error instanceof Error ? error.message : String(error)}. `
      + 'Set MESHROOMS_BIN_DIR to a private folder you can write to (outside your project), then run the command again.');
  }
}

/**
 * The install as it stands, when it needs no change: this version is recorded with this bundle's hash, every recorded
 * version still has its hash, and the launcher is byte for byte the one the newest of them needs. Then nothing is
 * written (no lock, no manifest), so a command run from the installed launcher never needs the bin folder writable,
 * and the launcher is checked before a runner or watcher starts from it. Anything else takes the full install.
 */
function intactInstall(source: string, version: string, dir: string, ui: UiManifest | undefined, listen: string | undefined) {
  try {
    // A UI the bundle carries must be installed beside it too (hashing it takes a few milliseconds).
    if (ui && carriedUi(source, version, ui) && !verifiedUi(join(dir, `ui-${version}`), ui)) return undefined;
    const hash = sha256(readFileSync(source)), file = `meshrooms-${version}.js`, manifest = readManifest(dir);
    if (manifest.versions[version]?.sha256 !== hash || manifest.versions[version]?.file !== file) return undefined;
    // And the listen client it carries, as it is.
    if (listen !== undefined && manifest.versions[version]?.listen?.sha256 !== sha256(Buffer.from(listen))) return undefined;
    const entries = Object.entries(manifest.versions);
    if (!entries.every(([v, entry]) => bundleIntact(dir, v, entry) && (!entry.listen || listenIntact(dir, v, entry.listen)))) return undefined;
    const [newest, entry] = entries.reduce((best, next) => compareVersions(next[0], best[0]) > 0 ? next : best);
    const launcher = join(dir, LAUNCHER);
    if (readFileSync(launcher, 'utf8') !== launcherSource(newest, entry.sha256, entry.listen?.sha256)) return undefined;
    assertPrivateDir(dir);
    return { dir, launcher, version: newest, installed: join(dir, file) };
  } catch { return undefined; }
}

/** Whether an installed version's bundle, and its listen client, still have the hashes recorded when they were installed. */
function bundleIntact(dir: string, version: string, entry: ManifestEntry) {
  try { return isVersion(version) && entry.file === `meshrooms-${version}.js` && sha256(readFileSync(join(dir, entry.file))) === entry.sha256; }
  catch { return false; }
}
function listenIntact(dir: string, version: string, listen: NonNullable<ManifestEntry['listen']>) {
  try { return listen.file === listenClientFile(version) && typeof listen.sha256 === 'string' && sha256(readFileSync(join(dir, listen.file))) === listen.sha256; }
  catch { return false; }
}

/** The bundle this process runs from, or undefined when running from source (bun run server/agent-cli.ts). */
export function runningBundle(path = import.meta.path) { return /\.[cm]?js$/.test(path) ? path : undefined; }
