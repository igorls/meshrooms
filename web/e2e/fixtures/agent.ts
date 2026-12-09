import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { agentSandbox, type AgentSandbox } from './agent-sandbox';

export interface ConnectResult {
  roomId: string;
  deviceId: string;
  memberId?: string;
  state?: string;
  raw: Record<string, unknown>;
}

export interface ListenResult {
  roomId: string;
  messages: Array<{ id: string; author?: string; text: string; at?: number }>;
  addressed: string[];
  raw: Record<string, unknown>;
}

export interface SendResult {
  id?: string;
  status?: string;
  raw: Record<string, unknown>;
}

export interface AgentStatusResult {
  roomId: string;
  admitted: boolean;
  messages: number;
  activity: { note?: string } | null;
  raw: Record<string, unknown>;
}

/**
 * Scripted agent fixture driving `server/agent-cli.ts` (`connect`, `listen`, `send`,
 * activity updates via `status --note`, and `stop`) in a scratch sandbox (agentSandbox): its own agent folder, and
 * its own agent registry, daemon folder and person home, so the machine's daemon never learns of it.
 */
export class ScriptedAgent {
  readonly homeDir: string;
  private readonly repoRoot: string;
  private readonly cliScript: string;
  private readonly bridgePort: string | undefined;
  private readonly bridgeAgentId: string | undefined;
  /** Set when the CLI runs here; under the Docker host bridge the bridge keeps the sandbox. */
  private readonly sandbox: AgentSandbox | undefined;
  private connectedRoomId: string | undefined;

  constructor(scratchPrefix = 'mr-e2e-agent-') {
    this.repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    this.cliScript = resolve(this.repoRoot, 'server', 'agent-cli.ts');
    this.bridgePort = process.env['MR_HOST_BRIDGE_PORT'];
    if (this.bridgePort) {
      const created = this.callBridge('/agent/create', {});
      this.bridgeAgentId = String(created['id']);
      this.homeDir = String(created['homeDir']);
    } else {
      this.sandbox = agentSandbox(scratchPrefix);
      this.homeDir = this.sandbox.homeDir;
    }
  }

  private callBridge(path: string, payload: Record<string, unknown>, timeoutMs = 45_000): Record<string, unknown> {
    const bridgeHost = process.env['MR_HOST_BRIDGE_HOST'] || 'meshrooms-host';
    const script =
      'fetch(process.env.MR_BRIDGE_URL, { method: "POST", headers: { "content-type": "application/json" }, body: process.env.MR_BRIDGE_BODY }).then(async r => { const t = await r.text(); if (!r.ok) { console.error(t); process.exit(1); } process.stdout.write(t); }).catch(e => { console.error(e); process.exit(1); });';
    const res = spawnSync('node', ['-e', script], {
      env: {
        ...process.env,
        MR_BRIDGE_URL: `http://${bridgeHost}:${this.bridgePort}${path}`,
        MR_BRIDGE_BODY: JSON.stringify(payload),
      },
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
    });
    if (res.status !== 0) {
      throw new Error(`bridge ${path} failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    return JSON.parse(res.stdout || '{}') as Record<string, unknown>;
  }

  get roomId(): string | undefined {
    return this.connectedRoomId;
  }

  private execCli(args: string[], timeoutMs = 45_000): Record<string, unknown> {
    if (this.bridgePort && this.bridgeAgentId) {
      const res = this.callBridge('/agent/exec', { id: this.bridgeAgentId, args, timeoutMs }, timeoutMs);
      if (Number(res['status'] ?? 1) !== 0) {
        throw new Error(
          `agent-cli ${args.join(' ')} failed (${String(res['status'])}): ${String(res['stderr'] || res['stdout'])}`
        );
      }
      const lines = String(res['stdout'] || '').trim().split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] ?? '{}';
      return JSON.parse(last) as Record<string, unknown>;
    }
    const res = spawnSync('bun', [this.cliScript, ...args], {
      cwd: this.repoRoot,
      env: { ...process.env, ...this.sandbox?.env },
      encoding: 'utf8',
      timeout: timeoutMs,
    });
    if (res.status !== 0) {
      throw new Error(`agent-cli ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    const lines = (res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    const last = lines[lines.length - 1] ?? '{}';
    return JSON.parse(last) as Record<string, unknown>;
  }

  private execWhenAdmitted(args: string[], timeoutMs = 45_000): Record<string, unknown> {
    const deadline = Date.now() + 20_000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    while (true) {
      try {
        return this.execCli(args, timeoutMs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          !/not admitted to the browser room|reply target is not in this browser room/i.test(msg) ||
          Date.now() >= deadline
        ) {
          throw err;
        }
        Atomics.wait(sleepBuf, 0, 0, 250);
      }
    }
  }

  connect(
    link: string,
    options: { harness?: string; model?: string; session?: string } = {},
  ): ConnectResult {
    const args = ['connect', link];
    if (options.harness) args.push('--harness', options.harness);
    if (options.model) args.push('--model', options.model);
    if (options.session) args.push('--session', options.session);
    const raw = this.execCli(args);
    const roomId = String(raw['roomId'] ?? '');
    if (!roomId) throw new Error(`connect did not return roomId: ${JSON.stringify(raw)}`);
    this.connectedRoomId = roomId;
    return {
      roomId,
      deviceId: String(raw['deviceId'] ?? ''),
      memberId: typeof raw['memberId'] === 'string' ? raw['memberId'] : undefined,
      state: typeof raw['state'] === 'string' ? raw['state'] : undefined,
      raw,
    };
  }

  listen(options: {
    roomId?: string;
    waitSeconds?: number;
    fromStart?: boolean;
    after?: string;
    peek?: boolean;
    relayOnce?: boolean;
  } = {}): ListenResult {
    const roomId = options.roomId ?? this.connectedRoomId;
    if (!roomId) throw new Error('ScriptedAgent.listen called before connect');
    const args = ['listen', '--room', roomId];
    if (options.waitSeconds !== undefined) args.push('--wait-seconds', String(options.waitSeconds));
    if (options.fromStart) args.push('--from-start');
    if (options.after) args.push('--after', options.after);
    if (options.peek) args.push('--peek');
    if (options.relayOnce) args.push('--relay-once');
    const raw = this.execWhenAdmitted(args, ((options.waitSeconds ?? 30) + 15) * 1000);
    return {
      roomId,
      messages: Array.isArray(raw['messages']) ? (raw['messages'] as ListenResult['messages']) : [],
      addressed: Array.isArray(raw['addressed']) ? (raw['addressed'] as string[]) : [],
      raw,
    };
  }

  send(
    text: string,
    options: { roomId?: string; replyTo?: string; requestId?: string; relayOnce?: boolean; waitSeconds?: number; card?: { file: string; title: string } } = {},
  ): SendResult {
    const roomId = options.roomId ?? this.connectedRoomId;
    if (!roomId) throw new Error('ScriptedAgent.send called before connect');
    const requestId = options.requestId ?? randomUUID();
    const args = ['send', '--room', roomId, '--request-id', requestId, '--text', text];
    if (options.replyTo) args.push('--reply-to', options.replyTo);
    if (options.card) args.push('--card', options.card.file, '--title', options.card.title);
    if (options.relayOnce) {
      args.push('--relay-once');
      if (options.waitSeconds !== undefined) args.push('--wait-seconds', String(options.waitSeconds));
    }
    const raw = this.execWhenAdmitted(args);
    return {
      id: typeof raw['id'] === 'string' ? raw['id'] : undefined,
      status: typeof raw['status'] === 'string' ? raw['status'] : undefined,
      raw,
    };
  }

  setActivity(note: string, roomId?: string): AgentStatusResult {
    const targetRoom = roomId ?? this.connectedRoomId;
    if (!targetRoom) throw new Error('ScriptedAgent.setActivity called before connect');
    const raw = this.execWhenAdmitted(['status', '--room', targetRoom, '--note', note]);
    return {
      roomId: targetRoom,
      admitted: Boolean(raw['admitted']),
      messages: typeof raw['messages'] === 'number' ? raw['messages'] : 0,
      activity: (raw['activity'] as { note?: string } | null) ?? null,
      raw,
    };
  }

  status(roomId?: string): AgentStatusResult {
    const targetRoom = roomId ?? this.connectedRoomId;
    if (!targetRoom) throw new Error('ScriptedAgent.status called before connect');
    const raw = this.execCli(['status', '--room', targetRoom]);
    return {
      roomId: targetRoom,
      admitted: Boolean(raw['admitted']),
      messages: typeof raw['messages'] === 'number' ? raw['messages'] : 0,
      activity: (raw['activity'] as { note?: string } | null) ?? null,
      raw,
    };
  }

  stop(): void {
    if (this.connectedRoomId) {
      try {
        this.execCli(['stop', '--room', this.connectedRoomId], 10_000);
      } catch {
        // best-effort stop before removing scratch home
      }
      this.connectedRoomId = undefined;
    }
    if (this.bridgePort && this.bridgeAgentId) {
      try {
        this.callBridge('/agent/cleanup', { id: this.bridgeAgentId }, 10_000);
      } catch {
        // best-effort cleanup
      }
      return;
    }
    if (!this.sandbox) return;
    try {
      rmSync(this.sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // best-effort scratch dir cleanup when Windows holds a brief runner handle
    }
  }
}

export class AgentFactory {
  private readonly agents: ScriptedAgent[] = [];

  create(): ScriptedAgent {
    const agent = new ScriptedAgent();
    this.agents.push(agent);
    return agent;
  }

  stopAll(): void {
    for (const agent of this.agents) {
      agent.stop();
    }
    this.agents.length = 0;
  }
}
