#!/usr/bin/env bun
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { agentSandbox, type AgentSandbox } from './fixtures/agent-sandbox';
import { startCoordinator, type CoordinatorHandle } from './fixtures/coordinator';
import { startDaemon, type DaemonHandle } from './fixtures/daemon';
import { buildHistorySeederIife } from './fixtures/history';

const webRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(webRoot, '..');

const dockerCheck = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
  encoding: 'utf8',
});
if (dockerCheck.status !== 0) {
  console.error('Docker daemon is unreachable:', dockerCheck.stderr || dockerCheck.stdout);
  process.exit(1);
}

const coordinators = new Map<string, CoordinatorHandle>();
const daemons = new Map<string, DaemonHandle>();
/** Scripted agents' sandboxes, by id: the agent CLI runs here, on the host, so it must stay off the host's own daemon. */
const agentSandboxes = new Map<string, AgentSandbox>();

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

async function freePort(): Promise<number> {
  const { createServer: createNetServer } = await import('node:net');
  return await new Promise<number>((resPort, rejPort) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rejPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        rejPort(new Error('No free port'));
        return;
      }
      const p = addr.port;
      srv.close(() => resPort(p));
    });
  });
}

const server = createServer(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const url = req.url ?? '/';

    if (url === '/coordinator/start') {
      const port = Number(body['port'] ?? 0) || (await freePort());
      const handle = await startCoordinator({
        port,
        distDir: typeof body['distDir'] === 'string' ? body['distDir'] : undefined,
        relay: Boolean(body['relay']),
        previousDist: typeof body['previousDist'] === 'string' ? body['previousDist'] : undefined,
      });
      const id = randomUUID();
      coordinators.set(id, handle);
      sendJson(res, 200, { id, port: handle.port, origin: handle.origin, distDir: handle.distDir });
      return;
    }

    if (url === '/coordinator/stop') {
      const id = String(body['id'] ?? '');
      const handle = coordinators.get(id);
      coordinators.delete(id);
      if (handle) await handle.stop();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url === '/daemon/start') {
      const handle = await startDaemon({
        distDir: typeof body['distDir'] === 'string' ? body['distDir'] : undefined,
        mode: body['mode'] === 'release' ? 'release' : body['mode'] === 'source' ? 'source' : undefined,
        roomService: typeof body['roomService'] === 'string' ? body['roomService'] : undefined,
      });
      const id = randomUUID();
      daemons.set(id, handle);
      const parsed = new URL(handle.origin);
      sendJson(res, 200, {
        id,
        port: Number(parsed.port),
        origin: handle.origin,
        ticketUrl: handle.ticketUrl,
        mode: handle.mode,
      });
      return;
    }

    if (url === '/daemon/stop') {
      const id = String(body['id'] ?? '');
      const handle = daemons.get(id);
      daemons.delete(id);
      if (handle) await handle.stop();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url === '/agent/create') {
      const id = randomUUID();
      const sandbox = agentSandbox('mr-docker-agent-');
      agentSandboxes.set(id, sandbox);
      sendJson(res, 200, { id, homeDir: sandbox.homeDir });
      return;
    }

    if (url === '/agent/exec') {
      const id = String(body['id'] ?? '');
      const sandbox = agentSandboxes.get(id);
      if (!sandbox) {
        sendJson(res, 404, { error: 'Unknown agent id' });
        return;
      }
      const args = Array.isArray(body['args']) ? body['args'].map(String) : [];
      const cliScript = resolve(repoRoot, 'server', 'agent-cli.ts');
      const runRes = spawnSync('bun', [cliScript, ...args], {
        cwd: repoRoot,
        env: { ...process.env, ...sandbox.env },
        encoding: 'utf8',
        timeout: Number(body['timeoutMs'] ?? 45_000),
      });
      sendJson(res, 200, {
        status: runRes.status ?? 1,
        stdout: runRes.stdout ?? '',
        stderr: runRes.stderr ?? '',
      });
      return;
    }

    if (url === '/agent/cleanup') {
      const id = String(body['id'] ?? '');
      const sandbox = agentSandboxes.get(id);
      agentSandboxes.delete(id);
      if (sandbox) rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url === '/history/seeder-iife') {
      const iife = await buildHistorySeederIife();
      sendJson(res, 200, { iife });
      return;
    }

    sendJson(res, 404, { error: `Unknown bridge path: ${url}` });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

await new Promise<void>(resolveListen => server.listen(0, '0.0.0.0', resolveListen));
const addr = server.address();
if (!addr || typeof addr === 'string') {
  throw new Error('Could not bind bridge server');
}
const bridgePort = addr.port;

const args = process.argv.slice(2);
try {
  const exitCode = await new Promise<number>(resolveExit => {
    const child = spawn(
      'docker',
      [
        'run',
        '--rm',
        '--add-host=meshrooms-host:host-gateway',
        '-v',
        `${repoRoot}:/work`,
        '-w',
        '/work/web',
        '-e',
        `MR_HOST_BRIDGE_PORT=${bridgePort}`,
        '-e',
        'MR_HOST_BRIDGE_HOST=meshrooms-host',
        '-e',
        'MR_DOCKER_E2E=1',
        'mcr.microsoft.com/playwright:v1.65.1-noble',
        'node',
        './node_modules/@playwright/test/cli.js',
        'test',
        ...args,
      ],
      {
        cwd: webRoot,
        stdio: 'inherit',
      }
    );
    child.once('exit', code => resolveExit(code ?? 1));
    child.once('error', err => {
      console.error('Failed to launch docker:', err);
      resolveExit(1);
    });
  });
  process.exitCode = exitCode;
} finally {
  await Promise.all([
    ...[...coordinators.values()].map(c => c.stop().catch(() => undefined)),
    ...[...daemons.values()].map(d => d.stop().catch(() => undefined)),
  ]);
  for (const sandbox of agentSandboxes.values()) {
    try {
      rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows directory handle locks during teardown.
    }
  }
  server.close();
}
