import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export interface DaemonHandle {
  readonly origin: string;
  readonly ticketUrl: string;
  readonly mode: 'source' | 'release';
  readonly logPath?: string;
  joinRoom?(url: string, name: string): void;
  stop(): Promise<void>;
}

export async function startDaemon(
  options: { distDir?: string; mode?: 'source' | 'release'; roomService?: string } = {}
): Promise<DaemonHandle> {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  const mode = options.mode ?? (process.env['MESHROOMS_DAEMON_MODE'] === 'release' ? 'release' : 'source');
  const scratch = mkdtempSync(join(tmpdir(), 'mr-e2e-daemon-'));
  const apiDir = join(scratch, 'daemon');
  const homeDir = join(scratch, 'person');
  const registryFile = join(scratch, 'agent-homes.json');

  if (mode === 'release' || options.roomService) {
    const distDir = options.distDir ?? resolve(import.meta.dirname, '..', '..', 'dist-served');
    const binPath = resolve(repoRoot, 'packages', 'meshrooms', 'bin', 'meshrooms.js');
    if (mode === 'release' && !existsSync(binPath)) {
      throw new Error(`Release bridge bundle not found at ${binPath}. Run \`bun run build:bridge\` first.`);
    }
    mkdirSync(apiDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    const cmd =
      mode === 'release'
        ? [binPath, 'daemon', 'run']
        : ['run', resolve(repoRoot, 'server', 'agent-cli.ts'), 'daemon', 'run'];

    const child = spawn('bun', cmd, {
      cwd: repoRoot,
      env: {
        ...process.env,
        MESHROOMS_DAEMON_DIR: apiDir,
        MESHROOMS_PERSON_HOME: homeDir,
        MESHROOMS_AGENT_REGISTRY: registryFile,
        MESHROOMS_LOCAL_PORT: '0',
        ...(mode === 'source' ? { MESHROOMS_LOCAL_UI_DIR: distDir } : {}),
        ...(options.roomService ? { MESHROOMS_ROOM_SERVICE: options.roomService } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', d => { stdout += d.toString(); });
    child.stderr?.on('data', d => { stderr += d.toString(); });

    const logPath = join(apiDir, 'daemon.log');
    const apiFile = join(apiDir, 'local-api.json');
    let exitInfo: string | null = null;
    child.once('exit', code => { exitInfo = `Daemon exited early (${code}). stdout=${stdout} stderr=${stderr}`; });

    const readyMarker = mode === 'release' ? 'serving the verified UI' : 'local API: serving';
    const deadline = Date.now() + 20_000;
    let apiPort: number | undefined;
    while (Date.now() < deadline) {
      if (exitInfo) throw new Error(exitInfo);
      if (existsSync(apiFile) && existsSync(logPath)) {
        const logText = readFileSync(logPath, 'utf8');
        if (logText.includes(readyMarker)) {
          try {
            const parsed = JSON.parse(readFileSync(apiFile, 'utf8')) as { port?: number };
            if (typeof parsed.port === 'number' && parsed.port > 0) {
              apiPort = parsed.port;
              break;
            }
          } catch {
            // Wait for complete atomic write.
          }
        }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    if (!apiPort) {
      child.kill();
      const logTail = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '(no daemon.log)';
      throw new Error(`Daemon (${mode}) did not become ready. log=${logTail} stderr=${stderr}`);
    }

    const linkJson = execFileSync(
      'bun',
      [
        '-e',
        'import { requestBrowserLink } from "./server/local-api.ts"; const l = await requestBrowserLink(process.argv[1], p => p === Number(process.argv[2])); console.log(JSON.stringify(l));',
        apiDir,
        String(child.pid ?? 0),
      ],
      { cwd: repoRoot, encoding: 'utf8' }
    );
    const link = JSON.parse(linkJson.trim()) as { url: string };

    return {
      origin: `http://127.0.0.1:${String(apiPort)}`,
      ticketUrl: link.url,
      mode,
      logPath,
      joinRoom(url: string, name: string) {
        const token = execFileSync(
          'bun',
          [
            '-e',
            `import { readLocalApi, localControlToken } from './server/local-api.ts';
             const api = readLocalApi(${JSON.stringify(apiDir)});
             if (!api) throw new Error('missing local api');
             console.log(localControlToken(api.secret));`,
          ],
          { cwd: repoRoot, encoding: 'utf8' }
        ).trim();
        const cliPath = resolve(repoRoot, 'server', 'agent-cli.ts');
        const env = {
          ...process.env,
          MESHROOMS_DAEMON_DIR: apiDir,
          MESHROOMS_PERSON_HOME: homeDir,
          MESHROOMS_AGENT_REGISTRY: registryFile,
        };
        const initRes = spawnSync('bun', ['run', cliPath, 'person', 'init'], {
          cwd: repoRoot,
          env,
          encoding: 'utf8',
          timeout: 15_000,
        });
        if (initRes.status !== 0) {
          throw new Error(`daemon person init failed (${initRes.status}): ${initRes.stderr || initRes.stdout}`);
        }
        const res = spawnSync(
          'bun',
          ['run', cliPath, 'person', 'join', url, '--name', name],
          {
            cwd: repoRoot,
            env,
            input: `${token}\n`,
            encoding: 'utf8',
            timeout: 30_000,
          }
        );
        if (res.status !== 0) {
          throw new Error(`daemon joinRoom failed (${res.status}): ${res.stderr || res.stdout}`);
        }
      },
      async stop() {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          child.kill();
        }
        await new Promise<void>(r => {
          child.once('exit', () => r());
          setTimeout(r, 2500);
        });
        try {
          rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch {
          // Windows may briefly hold daemon.log handles after process exit.
        }
      },
    };
  }

  const distDir = options.distDir ?? resolve(import.meta.dirname, '..', '..', 'dist-served');

  const script = `
    import { startLocalApi, requestBrowserLink } from './server/local-api.ts';
    import { RemoteMachines } from './server/control-machines.ts';
    // The controller's side as the daemon has it, with no socket behind it: nothing is enrolled here.
    const offline = () => { throw Object.assign(new Error('This daemon stands in for the app: it has no control socket.'), { status: 409, code: 'control-no-identity' }); };
    const machines = new RemoteMachines({ home: ${JSON.stringify(homeDir)}, log: () => {}, service: () => 'http://127.0.0.1:1', enabled: () => false,
      transport: { identity: async () => offline(), send: async () => offline(), sync: async () => {}, askPeers: () => {} } });
    const agents = {
      deps: {} as never,
      scanner: {
        scan: async () => [
          { harness: 'claude', label: 'Claude Code', detected: true, version: '2.1.0', sessionsAvailable: true },
          { harness: 'codex', label: 'Codex', detected: true, version: '0.160.0', sessionsAvailable: true },
          { harness: 'hermes', label: 'Hermes', detected: false, sessionsAvailable: false, reason: 'not-found' },
          { harness: 'agy', label: 'Antigravity', detected: false, sessionsAvailable: false, reason: 'not-found' },
          { harness: 'exec', label: 'Custom command', detected: true, sessionsAvailable: false, reason: 'custom-command' },
        ],
        sessions: async (harness) => ({
          harness,
          sessionsAvailable: harness === 'claude' || harness === 'codex',
          sessions: harness === 'codex'
            ? [{ id: 'codex-e2e-1', title: 'Codex E2E thread', folder: 'meshrooms', lastActiveAt: new Date().toISOString() }]
            : [],
          truncated: false,
        }),
      },
    };
    const srv = startLocalApi({ dir: ${JSON.stringify(apiDir)}, home: ${JSON.stringify(homeDir)}, port: 0, distDir: ${JSON.stringify(distDir)}, log: () => {}, agents, machines });
    const link = await requestBrowserLink(${JSON.stringify(apiDir)}, () => true);
    console.log(JSON.stringify({ origin: srv.url, ticketUrl: link.url }));
    process.stdin.resume();
    process.on('SIGTERM', () => { srv.stop(); process.exit(0); });
  `;

  const child = spawn('bun', ['-e', script], {
    cwd: repoRoot,
    env: {
      ...process.env,
      MESHROOMS_LOCAL_UI_DIR: distDir,
      ...(options.roomService ? { MESHROOMS_ROOM_SERVICE: options.roomService } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stderr?.on('data', d => { stderr += d.toString(); });

  const info = await new Promise<{ origin: string; ticketUrl: string }>((resolveInfo, rejectInfo) => {
    const timer = setTimeout(() => {
      child.kill();
      rejectInfo(new Error(`Daemon startup timed out. stdout=${stdout} stderr=${stderr}`));
    }, 15_000);

    child.stdout?.on('data', d => {
      stdout += d.toString();
      const line = stdout.split(/\r?\n/).find(l => l.trim().startsWith('{'));
      if (line) {
        clearTimeout(timer);
        resolveInfo(JSON.parse(line) as { origin: string; ticketUrl: string });
      }
    });

    child.once('exit', code => {
      clearTimeout(timer);
      rejectInfo(new Error(`Daemon exited (${code}). stderr=${stderr}`));
    });
  });

  return {
    origin: info.origin,
    ticketUrl: info.ticketUrl,
    mode: 'source',
    async stop() {
      child.kill();
      await new Promise<void>(r => {
        child.once('exit', () => r());
        setTimeout(r, 2000);
      });
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
