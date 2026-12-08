import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserPeers } from '../../src/browser/peers';
import { claimFence, identity as browserIdentity, resetIdentityCache, sign as browserSign } from '../../src/browser/storage';
import { installFakeIndexedDB } from '../../src/browser/test-indexeddb';
import {
  buildTopicAssignOp,
  buildTopicMergeOp,
  curationTargetKey,
  MAX_MERGES_PER_MEMBER,
  MAX_PENDING_CURATION_OPS,
  resolveEffectiveTopic,
  TOPIC_MERGE_LIMIT_MESSAGE,
  type TopicCurationPacket,
  type TopicCurationState,
} from '../../src/browser/topic-curation';
import type { RoomStatus } from '../../src/browser/protocol';
import { agentCli } from '../agent-cli';
import {
  BrowserAgent,
  listenRemembering,
  recordAgentLink,
  roleOptInBrowser,
  roleStatusBrowser,
  runBridge,
  sealBoundedState,
  sendBrowser,
  topicAssignBrowser,
  topicMergeBrowser,
  topicUndoBrowser,
} from '../browser-agent';
import { SEALED_STATE_MAX_BYTES } from '../../src/browser/relay-crypto';
import { handleMessage, TOOL_SCHEMAS } from '../mcp';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { RELAY_STATE_MAX_BODY_BYTES, RelayService, type RelaySocketData } from './relay';
import { WakeConnector } from './wake-connector';
import { joinProof, newJoinKey } from '../../src/browser/join-proof';

/**
 * Redeems an agent link as the app's page makes one (server/local-api.ts): its secret kept by the host's device and the
 * agent proving its key with it, so the host's roster lists the agent (it lists no device on the service's word alone).
 */
async function redeemByLink(host: BrowserAgent, agent: BrowserAgent, token: string, label: string) {
  const key = newJoinKey();
  recordAgentLink(host.dir, { key });
  const self = await agent.ensureIdentity();
  await agent.command('agent-redeem', { token, label, ...(await agent.encBinding()), proof: await joinProof(key, host.roomId, self.publicKey) });
}

const tempDirs: string[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

function makeTempDir(prefix = 'mr-roles-e2e-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function startTestStack() {
  const dir = makeTempDir('mr-roles-stack-');
  const lobbyDbPath = join(dir, 'lobby.sqlite');
  const relayDbPath = join(dir, 'relay.sqlite');
  const logs: string[] = [];

  let handler!: ReturnType<typeof browserHandler>;
  let relay!: RelayService;
  const server = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: RELAY_STATE_MAX_BODY_BYTES,
    fetch(request, srv) {
      return handler(
        request,
        srv.requestIP(request)?.address || '127.0.0.1',
        (req, data) => srv.upgrade(req, { data: data as RelaySocketData }),
      );
    },
    websocket: {
      open(ws) { relay.websocket.open?.(ws); },
      message(ws, message) { relay.websocket.message?.(ws, message); },
      close(ws, code, reason) { relay.websocket.close?.(ws, code, reason); },
      drain(ws) { relay.websocket.drain?.(ws); },
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;
  const relayUrl = `ws://127.0.0.1:${server.port}/api/relay/v1`;
  const lobby = new BrowserLobby(lobbyDbPath, {
    origin,
    relayUrl,
    invites: 'off',
    maxRooms: 64,
  });
  const wakeConnector = new WakeConnector({
    dbPath: relayDbPath,
    secret: 'roles-e2e-relay-secret-32-bytes-minimum!',
    allowLoopbackHttp: true,
    retryDelayMs: 50,
    log: line => logs.push(line),
  });
  relay = new RelayService({
    lobby,
    wakeConnector,
    dbPath: relayDbPath,
    log: line => logs.push(line),
  });
  handler = browserHandler(lobby, origin, dir, { apiLimit: 2000, relay });

  const stop = () => {
    try { server.stop(true); } catch { /* ignore */ }
    try { relay.close(); } catch { /* ignore */ }
    try { wakeConnector.close(); } catch { /* ignore */ }
    try { lobby.close(); } catch { /* ignore */ }
  };
  cleanups.push(stop);

  return { origin, relayUrl, lobby, relay, logs, stop };
}

function startRunner(agent: BrowserAgent, opts: { roleLeaseRenewMs?: number } = {}) {
  const ac = new AbortController();
  const logs: string[] = [];
  const promise = runBridge(agent, line => logs.push(line), {
    signal: ac.signal,
    pause: ms => Bun.sleep(Math.min(ms, 40)),
    idlePollEvery: 1,
    vfsEnabled: false,
    ...(opts.roleLeaseRenewMs !== undefined ? { roleLeaseRenewMs: opts.roleLeaseRenewMs } : {}),
  }).catch(err => err);
  const stop = async () => {
    ac.abort();
    await promise;
  };
  cleanups.push(stop);
  return { stop, logs };
}

describe('Agent Roles & Curator E2E (BrowserLobby + Relay + live runners + CLI + MCP)', () => {
  test('full Curator lifecycle: auto election, P2P topic-assign/merge, steering, failover epoch 2, human 1-click undo precedence, manual force-assign', async () => {
    const stack = startTestStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-host-');
    const agentAHome = makeTempDir('mr-agent-a-');
    const agentBHome = makeTempDir('mr-agent-b-');

    const host = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: join(hostHome, 'person.json') } });
    const agentA = new BrowserAgent(agentAHome, stack.origin, roomId);
    const agentB = new BrowserAgent(agentBHome, stack.origin, roomId);
    await host.ensureIdentity();
    await agentA.ensureIdentity();
    await agentB.ensureIdentity();

    await host.command('create', { title: 'Roles E2E', name: 'Alice', label: 'Host Desktop', ...(await host.encBinding()) });
    const invA = await host.command('agent-invite', { name: 'CuratorA' }) as { token: string };
    await redeemByLink(host, agentA, invA.token, 'Agent A Runner');
    const invB = await host.command('agent-invite', { name: 'CuratorB' }) as { token: string };
    await redeemByLink(host, agentB, invB.token, 'Agent B Runner');

    writeFileSync(join(agentA.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId }));
    writeFileSync(join(agentB.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId }));

    // 1. Start host runner (publishes host-signed roster over relay) and opt in Agent A first.
    const hostRunner = startRunner(host);
    await waitFor(() => !!host.members().memberId);
    const memberA = host.members().members.find(m => m.name === 'CuratorA')!.id;
    const memberB = host.members().members.find(m => m.name === 'CuratorB')!.id;

    // Host enables auto Curator mode & opts in Agent A first (so A deterministically acquires epoch 1).
    await host.command('settings', { floor: 'open', curator: { mode: 'auto' } });
    await roleOptInBrowser(host, { role: 'curator', memberId: memberA, optedIn: true });

    // 2. Start Agent A -> acquires Curator lease (epoch 1) automatically.
    const runnerA = startRunner(agentA);
    await waitFor(() => agentA.activeRoles().includes('curator'));
    // The host lists an agent once its runner has matched the agent's join proof to the link it made (a roster or two later).
    await waitFor(() => !!agentA.members().verifiedMembers?.some(m => m.id === memberA));
    const statusA1 = roleStatusBrowser(agentA);
    expect(statusA1.activeRoles).toEqual(['curator']);
    expect(statusA1.rolePolicy.curator.mode).toBe('auto');
    expect(statusA1.rolePolicy.curator.holderId).toBe(memberA);
    expect(statusA1.rolePolicy.curator.epoch).toBe(1);

    // Opt in Agent B too, start Agent B -> sees Agent A holding epoch 1 and does NOT displace it.
    await roleOptInBrowser(host, { role: 'curator', memberId: memberB, optedIn: true });
    const runnerB = startRunner(agentB);
    await waitFor(() => roleStatusBrowser(agentB).rolePolicy.curator.holderId === memberA);
    expect(agentB.activeRoles()).toEqual([]);

    // Host posts a message with an uncurated topicTag (both runners online -> fast P2P receipts!).
    const msgId = crypto.randomUUID();
    await sendBrowser(host, 'Let us review the launch plan @CuratorA @CuratorB', undefined, msgId, [], { topicTag: 'launch-draft' });
    await waitFor(() => agentA.messages().some(m => m.packet.body.id === msgId));
    await waitFor(() => agentB.messages().some(m => m.packet.body.id === msgId));

    // Honest-agent steering: Agent B is refused from topic-assign and topic-merge while A holds epoch 1!
    await expect(topicAssignBrowser(agentB, {
      requestId: crypto.randomUUID(),
      targetKind: 'message',
      targetId: msgId,
      topicTag: 'wrong/tag',
    })).rejects.toThrow(/CuratorA.*epoch 1/);
    await expect(topicMergeBrowser(agentB, {
      requestId: crypto.randomUUID(),
      sourceTopic: 'launch-draft',
      targetTopic: 'release/v1',
    })).rejects.toThrow(/CuratorA.*epoch 1/);

    // Agent A assigns topic `beta/launch` to the message via `topic-assign`.
    const assignRes = await topicAssignBrowser(agentA, {
      requestId: crypto.randomUUID(),
      targetKind: 'message',
      targetId: msgId,
      topicTag: 'beta/launch',
      reason: 'Normalize launch discussion',
    });
    expect(assignRes.status).toBe('shared');
    expect(assignRes.effectiveTopicTag).toBe('beta/launch');

    // Agent B receives the P2P curation packet over E2E relay and sees `effectiveTopicTag` in `listen`!
    await waitFor(() => {
      const resolved = resolveEffectiveTopic(agentB.topicCurationState(), 'message', msgId, 'launch-draft');
      return resolved.topicTag === 'beta/launch';
    });
    const listenB = await listenRemembering(agentB, 1, { fromStart: true }) as {
      activeRoles: string[];
      rolePolicy: { curator: { mode: string; holderId: string; epoch: number } };
      messages: Array<{ id: string; topicTag?: string; effectiveTopicTag?: string | null; curatedTopicTag?: string | null }>;
    };
    expect(listenB.activeRoles).toEqual([]);
    expect(listenB.rolePolicy.curator.holderId).toBe(memberA);
    const seenMsg = listenB.messages.find(m => m.id === msgId)!;
    expect(seenMsg.topicTag).toBe('launch-draft');
    expect(seenMsg.effectiveTopicTag).toBe('beta/launch');
    expect(seenMsg.curatedTopicTag).toBe('beta/launch');

    // 3. Agent A stops -> lease releases cleanly -> Agent B automatically acquires epoch 2!
    await runnerA.stop();
    await waitFor(() => agentB.activeRoles().includes('curator'));
    const statusB2 = roleStatusBrowser(agentB);
    expect(statusB2.activeRoles).toEqual(['curator']);
    expect(statusB2.rolePolicy.curator.holderId).toBe(memberB);
    expect(statusB2.rolePolicy.curator.epoch).toBe(2);

    // Agent A's historical tag survives intact on both Agent B and Host!
    expect(resolveEffectiveTopic(agentB.topicCurationState(), 'message', msgId, 'launch-draft').topicTag).toBe('beta/launch');
    await waitFor(() => resolveEffectiveTopic(host.topicCurationState(), 'message', msgId, 'launch-draft').topicTag === 'beta/launch');

    // 4. Human executes 1-click `topic-undo` -> human precedence holds and Agent B cannot overwrite it!
    const undoRes = await topicUndoBrowser(host, {
      requestId: crypto.randomUUID(),
      scope: 'assign',
      key: curationTargetKey('message', msgId),
      reason: 'Keep original draft tag',
    });
    expect(undoRes.status).toBe('shared');
    expect(undoRes.lockedByHuman).toBe(true);

    // Wait for Agent B to receive human undo; effective topic reverts to original `launch-draft` and is human-locked!
    await waitFor(() => resolveEffectiveTopic(agentB.topicCurationState(), 'message', msgId, 'launch-draft').lockedByHuman === true);
    expect(resolveEffectiveTopic(agentB.topicCurationState(), 'message', msgId, 'launch-draft').topicTag).toBe('launch-draft');

    // Agent B (holding epoch 2 Curator lease) tries to assign over the human undo -> op signs & syncs,
    // but human undo strictly outranks it so effective topic remains `launch-draft` on BOTH Agent B and Host!
    const overrideRes = await topicAssignBrowser(agentB, {
      requestId: crypto.randomUUID(),
      targetKind: 'message',
      targetId: msgId,
      topicTag: 'beta/override-attempt',
    });
    expect(overrideRes.status).toBe('shared');
    expect(resolveEffectiveTopic(agentB.topicCurationState(), 'message', msgId, 'launch-draft').topicTag).toBe('launch-draft');
    expect(resolveEffectiveTopic(agentB.topicCurationState(), 'message', msgId, 'launch-draft').lockedByHuman).toBe(true);
    // Wait briefly for Agent B's override op to replicate to Host, then verify Host ALSO keeps human precedence
    await waitFor(() => host.topicCurationOps().some(p => p.body.id === overrideRes.opId) || resolveEffectiveTopic(host.topicCurationState(), 'message', msgId, 'launch-draft').lockedByHuman);
    expect(resolveEffectiveTopic(host.topicCurationState(), 'message', msgId, 'launch-draft').topicTag).toBe('launch-draft');
    expect(resolveEffectiveTopic(host.topicCurationState(), 'message', msgId, 'launch-draft').lockedByHuman).toBe(true);

    // 5. Host force-assigns (`manual`) to Agent A -> non-pinned Agent B's lease lapses immediately!
    await host.command('settings', { floor: 'open', curator: { mode: 'manual', memberId: memberA } });
    await waitFor(() => agentB.activeRoles().length === 0);
    expect(roleStatusBrowser(agentB).rolePolicy.curator.mode).toBe('manual');
    await expect(topicAssignBrowser(agentB, {
      requestId: crypto.randomUUID(),
      targetKind: 'message',
      targetId: msgId,
      topicTag: 'beta/should-fail',
    })).rejects.toThrow(/manually assigned to CuratorA/i);

    await runnerB.stop();
    await hostRunner.stop();
  }, 30_000);

  test('CLI role-status, role-opt-in, topic-assign, topic-merge, topic-undo, and MCP schemas & topic descriptions', async () => {
    const stack = startTestStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-cli-host-');
    const agentHome = makeTempDir('mr-cli-agent-');

    const host = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: join(hostHome, 'person.json') } });
    const agent = new BrowserAgent(agentHome, stack.origin, roomId);
    await host.ensureIdentity();
    await agent.ensureIdentity();
    await host.command('create', { title: 'CLI Roles', name: 'Host', label: 'Desktop', ...(await host.encBinding()) });
    const inv = await host.command('agent-invite', { name: 'Wren' }) as { token: string };
    await redeemByLink(host, agent, inv.token, 'Wren Runner');
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId }));

    const hostRunner = startRunner(host);
    await waitFor(() => !!host.members().memberId);
    const wrenId = host.members().members.find(m => m.name === 'Wren')!.id;
    await host.command('settings', { floor: 'open', curator: { mode: 'auto' } });
    await host.command('role-opt-in', { role: 'curator', memberId: wrenId, optedIn: true });

    const agentRunner = startRunner(agent);
    await waitFor(() => agent.activeRoles().includes('curator'));
    // The host lists the agent once its runner has matched the agent's join proof to the link it made (a roster or two later).
    await waitFor(() => !!agent.members().verifiedMembers?.some(m => m.id === wrenId));

    const prevHome = process.env.MESHROOMS_AGENT_HOME;
    const prevWakeRoom = process.env.MESHROOMS_WAKE_ROOM;
    const prevWakeDir = process.env.MESHROOMS_WAKE_DIR;
    process.env.MESHROOMS_AGENT_HOME = agentHome;
    process.env.MESHROOMS_WAKE_ROOM = roomId;
    process.env.MESHROOMS_WAKE_DIR = join(agent.dir, 'wake');
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = prevHome;
      if (prevWakeRoom === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = prevWakeRoom;
      if (prevWakeDir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = prevWakeDir;
    });

    // Verify MCP tool schemas include role-status & topic-* and fix #269 topic description nit (allowed chars + "none").
    for (const toolName of ['send', 'task-add', 'task-update', 'ask'] as const) {
      const topicDesc = String((TOOL_SCHEMAS[toolName].schema.properties.topic as { description: string }).description);
      expect(topicDesc).toContain('a-z, 0-9, and -');
      expect(topicDesc.toLowerCase()).toContain('none');
    }
    const listResp = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: roomId, vfsEnabled: false }) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = listResp.result.tools.map(t => t.name);
    expect(toolNames).toContain('role-status');
    expect(toolNames).toContain('topic-assign');
    expect(toolNames).toContain('topic-merge');
    expect(toolNames).toContain('topic-undo');

    // Call `role-status` via MCP!
    const mcpRoleStatus = await handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'role-status', arguments: {} },
    }, { room: roomId, vfsEnabled: false }) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(mcpRoleStatus.result.isError).toBeUndefined();
    const parsedRoleStatus = JSON.parse(mcpRoleStatus.result.content[0]!.text);
    expect(parsedRoleStatus.activeRoles).toEqual(['curator']);

    // Call `topic-merge` via MCP -> succeeds while Curator!
    const mcpMerge = await handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'topic-merge',
        arguments: { request_id: crypto.randomUUID(), from: 'old-tag', to: 'beta/launch', reason: 'Consolidate duplicates' },
      },
    }, { room: roomId, vfsEnabled: false }) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(mcpMerge.result.isError).toBeUndefined();
    expect(JSON.parse(mcpMerge.result.content[0]!.text).active).toBe(true);

    // Agent self opt-out outside wake via `role-opt-in --member me --off` -> lease lapses immediately!
    delete process.env.MESHROOMS_WAKE_ROOM;
    const optOut = await agentCli(['role-opt-in', '--room', roomId, '--role', 'curator', '--member', 'me', '--off']) as {
      roleOptIn: { optedIn: boolean };
    };
    expect(optOut.roleOptIn.optedIn).toBe(false);
    await waitFor(() => agent.activeRoles().length === 0);

    await agentRunner.stop();
    await hostRunner.stop();
  }, 25_000);

  test('BrowserPeers topic curation: persistence, MAX_MERGES_PER_MEMBER error surfacing (no silent drop), and pruning', async () => {
    installFakeIndexedDB();
    resetIdentityCache();
    const id = await browserIdentity();
    const roomId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const states: TopicCurationState[] = [];
    const status: RoomStatus = {
      roomId,
      title: 'Peers Curation QA',
      epoch: 'e1',
      hostOnline: true,
      deviceId: id.id,
      memberId,
      ownerId: memberId,
      members: [{ id: memberId, name: 'Alice', role: 'human' }],
      devices: [{ id: id.id, publicKey: id.publicKey, label: 'Browser', memberId, admittedAt: Date.now() }],
    };

    const peers = new BrowserPeers(
      { command: async () => status } as any,
      roomId,
      id.id,
      crypto.randomUUID(),
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      undefined,
      { topicCurationChanged: state => states.push(state) },
    );
    peers.fenced(await claimFence(`fence:${id.id}:${roomId}`));
    await peers.load();
    await peers.update(status);

    // Assign and merge via BrowserPeers directly
    const msgId = crypto.randomUUID();
    await peers.assignTopic('message', msgId, 'draft');
    await peers.mergeTopic('draft', 'beta/launch');
    expect(states.length).toBeGreaterThanOrEqual(2);
    const latest = states.at(-1)!;
    expect(resolveEffectiveTopic(latest, 'message', msgId, undefined).topicTag).toBe('beta/launch');

    // Fill member up to MAX_MERGES_PER_MEMBER (500) via existing packets, then call mergeTopic for #501 -> must throw clear error!
    const existingMerges: TopicCurationPacket[] = [];
    for (let i = 0; i < MAX_MERGES_PER_MEMBER; i++) {
      const body = buildTopicMergeOp({
        roomId,
        deviceId: id.id,
        memberId,
        sourceTopic: `src-${i}`,
        targetTopic: 'canon',
        revision: 1,
      });
      existingMerges.push({ body, signature: 'a'.repeat(88) });
    }
    // Inject into peers' held curation ops to test the 501st local merge cleanly without 500 WebCrypto signs
    (peers as unknown as { curationOps: TopicCurationPacket[] }).curationOps = existingMerges;
    await expect(peers.mergeTopic('src-overflow', 'canon')).rejects.toThrow(TOPIC_MERGE_LIMIT_MESSAGE);

    // Updating an EXISTING merge scope (e.g. `src-0` -> `canon-2`) when at 500 is allowed (supersedes in place!)
    await peers.mergeTopic('src-0', 'canon-2');
    expect(states.at(-1)!.aliases.get('src-0')?.targetTopic).toBe('canon-2');

    // Pruning drops dead targets & dead merges cleanly when no live messages/tasks/decisions reference them
    await peers.pruneTopicCuration();
    expect(peers.curationPackets()).toHaveLength(0);

    await peers.close();
  });

  test('runner automatically renews Curator lease on renewal interval (epoch unchanged, until extended)', async () => {
    const stack = startTestStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-renew-host-');
    const agentHome = makeTempDir('mr-renew-agent-');

    const host = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: join(hostHome, 'person.json') } });
    const agent = new BrowserAgent(agentHome, stack.origin, roomId);
    await host.ensureIdentity();
    await agent.ensureIdentity();
    await host.command('create', { title: 'Renew QA', name: 'Host', label: 'Desktop', ...(await host.encBinding()) });
    const inv = await host.command('agent-invite', { name: 'Renewer' }) as { token: string };
    await redeemByLink(host, agent, inv.token, 'Renewer Runner');

    const hostRunner = startRunner(host);
    await waitFor(() => !!host.members().memberId);
    const agentId = host.members().members.find(m => m.name === 'Renewer')!.id;
    await host.command('settings', { floor: 'open', curator: { mode: 'auto' } });
    await host.command('role-opt-in', { role: 'curator', memberId: agentId, optedIn: true });

    const agentRunner = startRunner(agent, { roleLeaseRenewMs: 120 });
    await waitFor(() => agent.activeRoles().includes('curator'));
    const firstLease = agent.settings().roleLeases?.find(l => l.role === 'curator')!;
    expect(firstLease.epoch).toBe(1);

    await waitFor(() => {
      const nextLease = agent.settings().roleLeases?.find(l => l.role === 'curator');
      return !!nextLease && nextLease.epoch === 1 && nextLease.until > firstLease.until;
    }, 5_000);

    await agentRunner.stop();
    await hostRunner.stop();
  }, 15_000);

  test('B1/SF3/SF4/SF5 regressions: agent re-assign after own undo, renewal backoff, +10m clock skew, and silent outbox drop', async () => {
    const stack = startTestStack();
    const roomId = crypto.randomUUID();
    const hostHome = makeTempDir('mr-reg-host-');
    const agentHome = makeTempDir('mr-reg-agent-');
    const host = new BrowserAgent(hostHome, stack.origin, roomId, { person: { identityFile: join(hostHome, 'person.json') } });
    const agent = new BrowserAgent(agentHome, stack.origin, roomId);
    await host.ensureIdentity();
    await agent.ensureIdentity();
    await host.command('create', { title: 'Regressions', name: 'Host', label: 'Desk', ...(await host.encBinding()) });
    const inv = await host.command('agent-invite', { name: 'Cur' }) as { token: string };
    await redeemByLink(host, agent, inv.token, 'Cur Runner');
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: stack.origin, roomId }));

    const hostRunner = startRunner(host);
    await waitFor(() => !!host.members().memberId);
    const agentMember = host.members().members.find(m => m.name === 'Cur')!.id;
    await host.command('settings', { floor: 'open', curator: { mode: 'auto' } });
    await roleOptInBrowser(host, { role: 'curator', memberId: agentMember, optedIn: true });

    // B1 (runner path): topic-assign -> topic-undo -> topic-assign succeeds cleanly on the same message
    const agentRunner = startRunner(agent);
    await waitFor(() => agent.activeRoles().includes('curator'));
    await waitFor(() => !!agent.members().verifiedMembers?.some(m => m.id === agentMember));
    const msgId = crypto.randomUUID();
    await sendBrowser(host, 'hello @Cur', undefined, msgId, [], { topicTag: 'draft' });
    await waitFor(() => agent.messages().some(m => m.packet.body.id === msgId));

    const first = await topicAssignBrowser(agent, { requestId: crypto.randomUUID(), targetKind: 'message', targetId: msgId, topicTag: 'beta/launch' });
    expect(first.status).toBe('shared');
    expect(first.effectiveTopicTag).toBe('beta/launch');
    const undo = await topicUndoBrowser(agent, { requestId: crypto.randomUUID(), scope: 'assign', key: curationTargetKey('message', msgId) });
    expect(undo.status).toBe('shared');
    const second = await topicAssignBrowser(agent, { requestId: crypto.randomUUID(), targetKind: 'message', targetId: msgId, topicTag: 'beta/again' });
    expect(second.status).toBe('shared');
    expect(second.effectiveTopicTag).toBe('beta/again');
    await agentRunner.stop();

    // SF5: outbox file silently deleted by an older pre-upgrade runner throws explicit error instead of reporting shared
    const fakeReqId = crypto.randomUUID();
    const outboxDir = join(agent.dir, 'outbox');
    const silentDropper = (async () => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const files = (await import('node:fs')).readdirSync(outboxDir).filter(f => f.endsWith(`-${fakeReqId}.json`));
        if (files.length) {
          for (const f of files) rmSync(join(outboxDir, f), { force: true });
          return;
        }
        await Bun.sleep(20);
      }
    })();
    // Ensure agent thinks it holds lease so queueTopicCurationBrowser enters outbox wait loop
    await expect(Promise.all([
      silentDropper,
      topicAssignBrowser(agent, { requestId: fakeReqId, targetKind: 'message', targetId: msgId, topicTag: 'beta/dropped' }),
    ])).rejects.toThrow(/dropped this topic curation request/i);

    // SF3: failing lease renewal backs off (>= 5s) instead of hammering every pass
    let failing = false;
    let failedCalls = 0;
    const origCmd = agent.command.bind(agent);
    (agent as unknown as { command: typeof agent.command }).command = (async (action: string, ...rest: unknown[]) => {
      if (action === 'role-lease' && failing) {
        failedCalls++;
        throw Object.assign(new Error('Room service rejected role-lease (429).'), { status: 429 });
      }
      return (origCmd as (...a: unknown[]) => Promise<unknown>)(action, ...rest);
    }) as typeof agent.command;
    const acRenew = new AbortController();
    const pRenew = runBridge(agent, () => {}, {
      signal: acRenew.signal,
      pause: ms => Bun.sleep(Math.min(ms, 40)),
      idlePollEvery: 1,
      vfsEnabled: false,
      roleLeaseRenewMs: 250,
    }).catch(() => {});
    cleanups.push(async () => { acRenew.abort(); await pRenew; });
    await waitFor(() => agent.activeRoles().includes('curator'));
    failing = true;
    await Bun.sleep(1_500);
    expect(failedCalls).toBeLessThanOrEqual(2);
    acRenew.abort();
    await pRenew;

    // SF4: local clock +10 min ahead of room service acquires once (<= 1 call in 1.5s) and reports activeRoles === ['curator']
    failing = false;
    let skewedCalls = 0;
    (agent as unknown as { command: typeof agent.command }).command = (async (action: string, ...rest: unknown[]) => {
      if (action === 'role-lease') skewedCalls++;
      return (origCmd as (...a: unknown[]) => Promise<unknown>)(action, ...rest);
    }) as typeof agent.command;
    const ahead = 10 * 60_000;
    const acSkew = new AbortController();
    const pSkew = runBridge(agent, () => {}, {
      signal: acSkew.signal,
      pause: ms => Bun.sleep(Math.min(ms, 40)),
      idlePollEvery: 1,
      vfsEnabled: false,
      now: () => Date.now() + ahead,
    }).catch(() => {});
    cleanups.push(async () => { acSkew.abort(); await pSkew; });
    await waitFor(() => skewedCalls > 0);
    await Bun.sleep(1_500);
    expect(skewedCalls).toBe(1);
    expect(agent.activeRoles(Date.now() + ahead)).toEqual(['curator']);
    acSkew.abort();
    await pSkew;

    await hostRunner.stop();
  }, 30_000);

  test('B2 & SF1 regressions: sealBoundedState trims large curation logs and BrowserPeers bounds unknown-target floods', async () => {
    // B2: sealBoundedState with 600 curation ops fits cleanly inside SEALED_STATE_MAX_BYTES without throwing
    const dir = makeTempDir('mr-seal-reg-');
    const roomId = crypto.randomUUID();
    const agent = new BrowserAgent(dir, 'http://127.0.0.1:1', roomId);
    await agent.ensureIdentity();
    const memberId = crypto.randomUUID();
    const ops: TopicCurationPacket[] = Array.from({ length: 600 }, () => ({
      body: buildTopicAssignOp({
        roomId,
        deviceId: 'd'.repeat(64),
        memberId,
        targetKind: 'message',
        targetId: crypto.randomUUID(),
        topicTag: 'team/launch',
        revision: 1,
        reason: 'grouped with the launch thread',
      }),
      signature: 's'.repeat(88),
    }));
    const blob = await sealBoundedState(agent, {
      v: 1,
      highestRosterVersion: 0,
      messages: [],
      taskOps: [],
      decisionOps: [],
      reactionOps: [],
      retractOps: [],
      topicCurationOps: ops,
    });
    expect(Buffer.byteLength(blob, 'utf8')).toBeLessThanOrEqual(SEALED_STATE_MAX_BYTES);

    // SF1: BrowserPeers rejects extra signed fields AND caps unknown-target sync floods to MAX_PENDING_CURATION_OPS
    installFakeIndexedDB();
    resetIdentityCache();
    const id = await browserIdentity();
    const peerRoomId = crypto.randomUUID();
    const peerMemberId = crypto.randomUUID();
    const status: RoomStatus = {
      roomId: peerRoomId,
      title: 'Bound QA',
      epoch: 'e1',
      hostOnline: true,
      deviceId: id.id,
      memberId: peerMemberId,
      ownerId: peerMemberId,
      members: [{ id: peerMemberId, name: 'Host', role: 'human' }],
      devices: [{ id: id.id, publicKey: id.publicKey, label: 'Browser', memberId: peerMemberId, admittedAt: Date.now() }],
    };
    const peers = new BrowserPeers(
      { command: async () => status } as any,
      peerRoomId,
      id.id,
      crypto.randomUUID(),
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      () => {},
      undefined,
      {},
    );
    peers.fenced(await claimFence(`fence:${id.id}:${peerRoomId}`));
    await peers.load();
    await peers.update(status);

    const accept = (peers as unknown as { acceptCuration(sync: unknown, fromRelay?: boolean): Promise<void> }).acceptCuration.bind(peers);
    // Padded op rejected outright
    const padded = buildTopicAssignOp({ roomId: peerRoomId, deviceId: id.id, memberId: peerMemberId, targetKind: 'message', targetId: crypto.randomUUID(), topicTag: 'flood', revision: 1 });
    (padded as unknown as Record<string, unknown>).pad = 'p'.repeat(200);
    await accept({ kind: 'topic-curation', roomId: peerRoomId, ops: [{ body: padded, signature: await browserSign(padded) }] }, false);
    expect(peers.curationPackets()).toHaveLength(0);

    // 400 valid unknown-target ops bounded to MAX_PENDING_CURATION_OPS (256)
    const validFlood: TopicCurationPacket[] = [];
    for (let i = 0; i < MAX_PENDING_CURATION_OPS + 144; i++) {
      const body = buildTopicAssignOp({ roomId: peerRoomId, deviceId: id.id, memberId: peerMemberId, targetKind: 'message', targetId: crypto.randomUUID(), topicTag: 'flood', revision: 1 });
      validFlood.push({ body, signature: await browserSign(body) });
    }
    await accept({ kind: 'topic-curation', roomId: peerRoomId, ops: validFlood }, false);
    expect(peers.curationPackets().length).toBeLessThanOrEqual(MAX_PENDING_CURATION_OPS);
    await peers.close();
  }, 30_000);
});
