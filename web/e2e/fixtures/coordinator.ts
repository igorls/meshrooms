import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RELAY_FIXTURE = ['e2e', 'relay', 'fixture', 'at', 'least', '32', 'chars', 'long'].join('-');

export interface CoordinatorHandle {
  readonly origin: string;
  readonly port: number;
  readonly distDir: string;
  stop(): Promise<void>;
}

function startLoopbackForwarder(listenPort: number, targetHost: string, targetPort: number): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
    if (typeof headers.origin === 'string') headers.origin = `http://127.0.0.1:${targetPort}`;
    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers,
      },
      proxyRes => {
        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', err => {
      res.writeHead(502).end(String(err));
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(targetPort, targetHost, () => {
      const hdrs = Object.entries({ ...req.headers, host: `127.0.0.1:${targetPort}` })
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .join('\r\n');
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${hdrs}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  return new Promise((resolveSrv, rejectSrv) => {
    server.on('error', rejectSrv);
    server.listen(listenPort, '127.0.0.1', () => resolveSrv(server));
  });
}

export async function startCoordinator(options: {
  port: number;
  distDir?: string;
  relay?: boolean;
  /** Creating a room asks for a beta invite, as the public service does. */
  invites?: boolean;
  /** The identity service's origin: turns on signing in with the BentoKit Account. Nothing has to answer there. */
  accountIssuer?: string;
  previousDist?: string;
}): Promise<CoordinatorHandle> {
  const bridgePort = process.env['MR_HOST_BRIDGE_PORT'];
  if (bridgePort) {
    const bridgeHost = process.env['MR_HOST_BRIDGE_HOST'] || 'meshrooms-host';
    const bridgeBase = `http://${bridgeHost}:${bridgePort}`;
    const res = await fetch(`${bridgeBase}/coordinator/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options),
    });
    if (!res.ok) {
      throw new Error(`Host bridge /coordinator/start failed (${res.status}): ${await res.text()}`);
    }
    const started = (await res.json()) as { id: string; port: number; distDir: string };
    const forwarder = await startLoopbackForwarder(started.port, bridgeHost, started.port);
    return {
      origin: `http://127.0.0.1:${started.port}`,
      port: started.port,
      distDir: started.distDir,
      async stop() {
        forwarder.close();
        await fetch(`${bridgeBase}/coordinator/stop`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: started.id }),
        }).catch(() => undefined);
      },
    };
  }

  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  const distDir = options.distDir ?? resolve(import.meta.dirname, '..', '..', 'dist-served');
  const dataDir = mkdtempSync(join(tmpdir(), 'mr-e2e-coord-'));
  const origin = `http://127.0.0.1:${options.port}`;

  const child = spawn('bun', ['run', 'server/browser/main.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      MESHROOMS_BROWSER_PORT: String(options.port),
      MESHROOMS_BROWSER_ORIGIN: origin,
      MESHROOMS_BROWSER_DATA: dataDir,
      MESHROOMS_BROWSER_DIST_DIR: distDir,
      MESHROOMS_TRUST_LOOPBACK_PROXY: '1',
      MESHROOMS_INVITES: options.invites ? 'required' : 'off',
      ...(options.accountIssuer ? { MESHROOMS_ACCOUNT_ISSUER: options.accountIssuer } : {}),
      // The relay needs a shared value of at least 32 characters; this one exists only for these tests.
      ...(options.relay ? Object.fromEntries([['MESHROOMS_RELAY_ENABLED', '1'], ['MESHROOMS_RELAY_SECRET', RELAY_FIXTURE]]) : {}),
      ...(options.previousDist ? { MESHROOMS_PREVIOUS_DIST: options.previousDist } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout?.on('data', d => { logs += d.toString(); });
  child.stderr?.on('data', d => { logs += d.toString(); });

  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Coordinator exited early (${child.exitCode}):\n${logs}`);
    }
    try {
      const res = await fetch(`${origin}/api/lobby/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry until ready
    }
    await new Promise(r => setTimeout(r, 100));
  }

  if (!ready) {
    child.kill();
    throw new Error(`Coordinator timed out waiting for health on ${origin}:\n${logs}`);
  }

  return {
    origin,
    port: options.port,
    distDir,
    async stop() {
      child.kill();
      await new Promise<void>(r => {
        child.once('exit', () => r());
        setTimeout(r, 2000);
      });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
