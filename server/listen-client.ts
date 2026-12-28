/**
 * The light client for `listen --until-addressed`: what the launcher (agent-install.ts launcherSource) runs instead of
 * the whole bridge while the machine's daemon serves listens (agent-cli.ts servedListens). A live session's listener
 * then is a small process that holds one request to the daemon open; the daemon waits for work, holds the live lease
 * in this process's name, and answers with what the bridge would have printed. This process prints it and exits with
 * its code, so the harness sees exactly what it would have seen.
 *
 * It imports nothing of the bridge (built on its own, it is a few kilobytes), so it never loads the bridge's code.
 * Whenever it can't be served it says so (undefined) and the launcher runs the bridge as before: the arguments or the
 * environment ask for something only the bridge does, no daemon runs or proves itself, or the daemon doesn't serve
 * listens. One that goes away mid-wait (a restart) is asked again, for up to RECONNECT_MS, before the bridge takes over.
 *
 * Nothing is sent to the daemon's port until it proved itself as `provenDaemon` in local-api.ts does (the hello
 * answered with the endpoint file's secret, for its own port, by the pid that file names): only then the control token.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** The request's shape; a daemon that doesn't know it answers so, and the bridge runs instead. */
export const LISTEN_SERVE_VERSION = 1;
export const LISTEN_SERVE_PATH = '/api/local/app/listen';
/** How long a listen whose daemon went away waits for the next one before running the bridge itself. */
export const RECONNECT_MS = 60_000;
/** Silence after which the daemon is taken for gone: it sends a beat far more often (SERVED_BEAT_MS). */
export const SERVED_SILENCE_MS = 90_000;
export const SERVED_BEAT_MS = 20_000;

/** The flags a served listen takes, as parseCliArgs reads them: the rest of `listen` is the bridge's alone. */
const VALUE_FLAGS = new Set(['--room', '--session', '--parent', '--pickup-minutes', '--max-wait-hours']);
const SWITCHES = new Set(['--until-addressed', '--no-session-check']);
/**
 * The environment a served listen may have: the daemon runs it with its own, so a listen given anything else of the
 * bridge's (MESHROOMS_*) runs the bridge itself. A wake (MESHROOMS_WAKE_ROOM) and a stateless agent (MESHROOMS_AGENT_KEY)
 * are never served: the bridge refuses the one and keeps the other in memory.
 */
const SERVED_ENV = new Set(['MESHROOMS_AGENT_HOME', 'MESHROOMS_AGENT_REGISTRY', 'MESHROOMS_DAEMON_DIR', 'MESHROOMS_BIN_DIR', 'MESHROOMS_SERVED_LISTENS', 'MESHROOMS_AUTO_DAEMON']);

type Env = Record<string, string | undefined>;

/** Case-insensitive lookup for an environment variable (Windows env names can differ in case). */
function envValue(env: Env, target: string): string | undefined {
  if (env[target] !== undefined) return env[target];
  const lower = target.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/** Whether the daemon can run these arguments: `listen --until-addressed --room ROOM` and the flags it takes, nothing else. */
export function servedListenArgs(args: readonly string[]): boolean {
  if (args[0] !== 'listen') return false;
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (SWITCHES.has(flag)) seen.add(flag);
    else if (VALUE_FLAGS.has(flag) && args[i + 1] !== undefined) { seen.add(flag); i++; }
    else return false;
  }
  return seen.has('--until-addressed') && seen.has('--room');
}
/** Whether this environment's MESHROOMS_* variables are ones a served listen honours (SERVED_ENV). */
export function servedListenEnv(env: Env): boolean {
  const flag = envValue(env, 'MESHROOMS_SERVED_LISTENS')?.trim().toLowerCase();
  if (flag && ['0', 'false', 'off', 'no'].includes(flag)) return false;
  return Object.keys(env).every(name => !/^MESHROOMS_/i.test(name) || env[name] === undefined || SERVED_ENV.has(name.toUpperCase()));
}
/** The agent home, as the bridge reads it (agent-cli.ts home). */
export const agentHomeFor = (env: Env, home = homedir()) => resolve(envValue(env, 'MESHROOMS_AGENT_HOME') || join(home, '.meshrooms', 'agents'));
/** The daemon's folder, as the bridge reads it (agent-daemon.ts daemonDir, agent-watch.ts agentHomesFile). */
export const daemonDirFor = (env: Env, home = homedir()) => {
  const dir = envValue(env, 'MESHROOMS_DAEMON_DIR');
  if (dir) return resolve(dir);
  const registry = envValue(env, 'MESHROOMS_AGENT_REGISTRY');
  return join(dirname(registry ? resolve(registry) : join(home, '.meshrooms', 'agent-homes.json')), 'daemon');
};

/** local-api.ts LOCAL_API_FILE, helloProof and localControlToken, which the daemon proves itself and is reached with. */
export const LOCAL_API_FILE = 'local-api.json';
const hmac = (secret: string, what: string) => createHmac('sha256', secret).update(what).digest('base64url');
export const helloProofFor = (secret: string, port: number, nonce: string) => hmac(secret, `meshrooms-local-hello:${port}:${nonce}`);
export const controlTokenFor = (secret: string) => hmac(secret, 'meshrooms-local-control');
const same = (a: string, b: string) => { const aa = Buffer.from(a), bb = Buffer.from(b); return aa.length === bb.length && timingSafeEqual(aa, bb); };

export type ClientDeps = {
  env: Env; pid: number; fetch: typeof fetch; now: () => number; sleep: (ms: number) => Promise<unknown>;
  alive: (pid: number) => boolean; readFile: (path: string) => string;
  /** Where the bridge's output goes: written whole before the client returns. */
  out: (text: string) => Promise<void>; err: (text: string) => Promise<void>;
};
const write = (stream: NodeJS.WriteStream) => (text: string) => new Promise<void>(done => { if (!text) done(); else stream.write(text, () => done()); });
export const clientDeps = (): ClientDeps => ({
  env: process.env, pid: process.pid, fetch, now: Date.now, sleep: ms => Bun.sleep(ms),
  alive: pid => { try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: string }).code === 'EPERM'; } },
  readFile: path => readFileSync(path, 'utf8'), out: write(process.stdout), err: write(process.stderr),
});

type Attempt = { exitCode: number } | 'fallback' | 'gone' | 'retry';
/**
 * Runs `listen --until-addressed` through the daemon: its exit code once the daemon answered, with what the bridge
 * would have printed already written, or undefined when the bridge has to run it instead (and nothing was written).
 */
export async function listenThroughDaemon(args: string[], deps: ClientDeps = clientDeps()): Promise<number | undefined> {
  if (!servedListenArgs(args) || !servedListenEnv(deps.env)) return undefined;
  const dir = daemonDirFor(deps.env), body = JSON.stringify({ v: LISTEN_SERVE_VERSION, args, agentHome: agentHomeFor(deps.env), pid: deps.pid });
  let served = false, retrying = false, lostAt: number | undefined;
  for (;;) {
    const attempt = await askDaemon(dir, body, deps, () => { served = true; retrying = true; lostAt = undefined; }, served || retrying);
    if (typeof attempt === 'object') return attempt.exitCode;
    if (attempt === 'retry') retrying = true;
    // Not served (anymore), or no daemon ran when this listen started: the bridge runs it.
    if (attempt === 'fallback' || (!served && !retrying)) return undefined;
    // It is starting/stopping or went away while waiting (a restart): the next daemon is asked, for a while.
    lostAt ??= deps.now();
    if (deps.now() - lostAt >= RECONNECT_MS) return undefined;
    await deps.sleep(1_000);
  }
}

async function askDaemon(dir: string, body: string, deps: ClientDeps, accepted: () => void, reconnecting: boolean): Promise<Attempt> {
  let record: { port?: unknown; pid?: unknown; secret?: unknown };
  try { record = JSON.parse(deps.readFile(join(dir, LOCAL_API_FILE))); } catch { return 'gone'; }
  const { port, pid, secret } = record ?? {};
  if (!Number.isSafeInteger(port) || !Number.isSafeInteger(pid) || typeof secret !== 'string' || secret.length < 32 || !deps.alive(pid as number)) return 'gone';
  const base = `http://127.0.0.1:${port}`, nonce = randomBytes(24).toString('base64url');
  try {
    const hello = await deps.fetch(`${base}/api/local/hello?nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
    const answer = hello.ok ? await hello.json() as { proof?: unknown; pid?: unknown } : {};
    if (typeof answer.proof !== 'string' || !same(answer.proof, helloProofFor(secret, port as number, nonce)) || answer.pid !== pid) return 'gone';
  } catch { return 'gone'; }
  // Ended by silence: a daemon that stopped answering (frozen, or its machine asleep and back) is asked again.
  const silence = new AbortController();
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const heard = () => { if (quiet) clearTimeout(quiet); quiet = setTimeout(() => silence.abort(), SERVED_SILENCE_MS); };
  try {
    heard();
    const response = await deps.fetch(`${base}${LISTEN_SERVE_PATH}`, { method: 'POST', redirect: 'error', signal: silence.signal, body,
      headers: { Authorization: `Bearer ${controlTokenFor(secret)}`, 'Content-Type': 'application/json' } });
    // Starting, or stopping for the next daemon: retry even for a fresh listen launched mid-restart.
    if (response.status === 503) return 'retry';
    // During reconnect, a newly started daemon binding the preferred port with a fresh secret between hello and POST
    // answers 401/403: re-read local-api.json and retry instead of falling back to a full bridge.
    if (reconnecting && (response.status === 401 || response.status === 403)) return 'gone';
    if (!response.ok || !response.body) return 'fallback';
    accepted();
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffered = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return 'gone';
      heard();
      buffered += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline); buffered = buffered.slice(newline + 1);
        if (!line.trim()) continue;
        let event: { log?: unknown; end?: { exitCode?: unknown; stdout?: unknown; stderr?: unknown }; fallback?: unknown };
        try { event = JSON.parse(line); } catch { continue; }
        if (typeof event.log === 'string') await deps.err(`${event.log}\n`);
        else if (event.fallback !== undefined) return 'fallback';
        else if (event.end && Number.isSafeInteger(event.end.exitCode)) {
          if (typeof event.end.stdout === 'string') await deps.out(`${event.end.stdout}\n`);
          if (typeof event.end.stderr === 'string') await deps.err(`${event.end.stderr}\n`);
          return { exitCode: event.end.exitCode as number };
        }
      }
    }
  } catch { return 'gone'; } finally { if (quiet) clearTimeout(quiet); }
}
