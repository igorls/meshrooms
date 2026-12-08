import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskBody } from '../../src/browser/board';
import { openDecision } from '../../src/browser/decisions';
import type { RoomStatus } from '../../src/browser/protocol';
import { agentCli, parseTopicFlag } from '../agent-cli';
import { BrowserAgent, buildNextHostRoster, describeDecision, listenRemembering, outboxProblem, relayListenOnce, relayWakeRegister, runBridge, sendBrowser, sendThreadFields, taskBrowser, decisionBrowser } from '../browser-agent';
import { EventFeed, localControlToken, readLocalApi, startLocalApi } from '../local-api';
import { initPerson, localMessages, recordPersonRoom } from '../person';
import { testDirectory } from '../test-directory';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { RELAY_STATE_MAX_BODY_BYTES, RelayService, type RelaySocketData } from './relay';
import { WakeConnector } from './wake-connector';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const roomId = crypto.randomUUID();
const alex = crypto.randomUUID();
const wren = crypto.randomUUID();
const members = [
  { id: alex, name: 'Alex', role: 'human' as const },
  { id: wren, name: 'Wren', role: 'agent' as const, operatorId: alex },
];

const waitFor = async (done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(25);
  }
};

function setupAgentRoom() {
  const dir = testDirectory('bridge-topics');
  cleanups.push(dir.cleanup);
  const agent = new BrowserAgent(dir.path, 'https://example.test', roomId);
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'https://example.test' }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'open' }));
  const askMsg = crypto.randomUUID();
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{
    packet: {
      body: {
        kind: 'message', roomId, id: askMsg, deviceId: 'a'.repeat(64), memberId: alex,
        text: '@Wren coordinate beta launch', at: Date.now(), topicTag: 'beta/launch',
      },
      signature: 'sig',
    },
    targets: [],
    receipts: [],
  }]));

  const prevHome = process.env.MESHROOMS_AGENT_HOME;
  const prevWakeRoom = process.env.MESHROOMS_WAKE_ROOM;
  const prevWakeDir = process.env.MESHROOMS_WAKE_DIR;
  process.env.MESHROOMS_AGENT_HOME = dir.path;
  process.env.MESHROOMS_WAKE_ROOM = roomId;
  process.env.MESHROOMS_WAKE_DIR = join(agent.dir, 'wake');
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = prevHome;
    if (prevWakeRoom === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = prevWakeRoom;
    if (prevWakeDir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = prevWakeDir;
  });

  const state = { stop: false };
  agent.command = (async (action: string) => {
    if (action !== 'status') return {};
    if (state.stop) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
    return { memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open' } };
  }) as BrowserAgent['command'];

  const logs: string[] = [];
  const bridge = runBridge(agent, line => logs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
  const stop = async () => { state.stop = true; await bridge; };
  cleanups.push(() => { state.stop = true; });
  const signedMessage = (id: string) => agent.messages().find(m => m.packet.body.id === id)?.packet.body;
  return { dir, agent, askMsg, stop, signedMessage, logs };
}

describe('parseTopicFlag, sendThreadFields, and outboxProblem', () => {
  test('parseTopicFlag normalizes valid nested topics, handles none when allowed, and rejects invalid tags', () => {
    expect(parseTopicFlag(undefined)).toBeUndefined();
    expect(parseTopicFlag('beta/launch')).toBe('beta/launch');
    expect(parseTopicFlag('#Beta / Launch')).toBe('beta/launch');
    expect(parseTopicFlag('beta › launch › checklist')).toBe('beta/launch/checklist');
    expect(parseTopicFlag('beta_launch/v2')).toBe('beta-launch/v2');
    expect(parseTopicFlag('none', true)).toBeNull();
    expect(parseTopicFlag(' NONE ', true)).toBeNull();
    // Outside task-update, "none" means "no topic" (omitted) rather than creating a literal #none topic.
    expect(parseTopicFlag('none', false)).toBeUndefined();
    expect(parseTopicFlag(' NONE ', false)).toBeUndefined();

    for (const bad of ['', '   ', '#', 'v1.2', 'a/b/c/d', '__proto__', 'a/constructor', 'a/prototype', 'bad!tag', 'a//b', 'a'.repeat(33), `${'a'.repeat(27)}/${'b'.repeat(27)}/${'c'.repeat(27)}`]) {
      expect(() => parseTopicFlag(bad)).toThrow(/a-z, 0-9, and -/);
      expect(() => parseTopicFlag(bad, true)).toThrow(/a-z, 0-9, and -/);
    }
  });

  test('sendThreadFields accepts standalone or threaded topicTag and rejects invalid wire-format topicTag', () => {
    const id = crypto.randomUUID(), asked = crypto.randomUUID();
    expect(sendThreadFields(id, undefined, { topicTag: 'beta/launch' })).toEqual({ topicTag: 'beta/launch' });
    expect(sendThreadFields(id, asked, { surface: 'outcome', topicTag: 'beta/launch' }))
      .toEqual({ threadId: `message:${asked}`, surface: 'outcome', topicTag: 'beta/launch' });
    for (const bad of ['Beta/Launch', 'a/b/c/d', '__proto__', '']) {
      expect(() => sendThreadFields(id, undefined, { topicTag: bad })).toThrow('--topic');
    }
  });

  test('outboxProblem validates topicTag on message, task, and decision intents', () => {
    const dir = testDirectory('bridge-topics-outbox');
    cleanups.push(dir.cleanup);
    const agent = new BrowserAgent(dir.path, 'https://example.test', roomId);
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
    writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'open' }));

    const id = crypto.randomUUID(), taskId = crypto.randomUUID(), decisionId = crypto.randomUUID();
    expect(outboxProblem(agent, wren, { id, text: 'hi', topicTag: 'beta/launch' })).toBeUndefined();
    expect(outboxProblem(agent, wren, { id, text: 'hi', topicTag: 'a/b/c/d' })).toContain('topic');

    expect(outboxProblem(agent, wren, { type: 'task', id, taskId, change: { title: 'Ship', topicTag: 'beta/launch' } })).toBeUndefined();
    expect(outboxProblem(agent, wren, { type: 'task', id, taskId, change: { topicTag: null } })).toBeUndefined();
    for (const bad of ['Beta/Launch', 'a/b/c/d', '__proto__', '', 42]) {
      expect(outboxProblem(agent, wren, { type: 'task', id, taskId, change: { title: 'Ship', topicTag: bad } })).toContain('topic');
    }

    expect(outboxProblem(agent, wren, {
      type: 'decision', id, decisionId, action: 'open', question: 'Ship?', context: '', mode: 'choice',
      options: ['Yes', 'No'], askAgents: false, closesAt: null, topicTag: 'beta/launch',
    })).toBeUndefined();
    for (const bad of ['Beta/Launch', 'a/b/c/d', '__proto__', '', 42]) {
      expect(outboxProblem(agent, wren, {
        type: 'decision', id, decisionId, action: 'open', question: 'Ship?', context: '', mode: 'choice',
        options: ['Yes', 'No'], askAgents: false, closesAt: null, topicTag: bad,
      })).toContain('topic');
    }
  });
});

describe('Agent Bridge CLI + runner end-to-end topicTag support', () => {
  test('help output documents --topic on send, task-add, task-update, and ask', async () => {
    const out = await agentCli(['help']) as { usage: string[] };
    const line = (cmd: string) => out.usage.find(u => u.startsWith(`${cmd} `)) ?? '';
    expect(line('send')).toContain('[--topic TAG]');
    expect(line('task-add')).toContain('[--topic TAG]');
    expect(line('task-update')).toContain('[--topic TAG|none]');
    expect(line('ask')).toContain('[--topic TAG]');
  });

  test('send CLI normalizes and signs --topic, rejects invalid tags, and runner drops tampered outbox items', async () => {
    const { agent, askMsg, stop, signedMessage, logs } = setupAgentRoom();
    const taggedId = crypto.randomUUID(), outcomeId = crypto.randomUUID(), plainId = crypto.randomUUID();

    // Send with raw human-formatted nested topic -> normalized to beta/launch.
    void agentCli(['send', '--room', roomId, '--request-id', taggedId, '--text', 'Checklist ready', '--topic', '#Beta / Launch']).catch(() => undefined);
    // Send combining --topic with --reply-to and --outcome.
    void agentCli(['send', '--room', roomId, '--request-id', outcomeId, '--text', 'Done!', '--reply-to', askMsg, '--outcome', '--topic', 'beta/launch/qa']).catch(() => undefined);
    // Plain send without --topic and send with --topic none both omit topicTag.
    const noneId = crypto.randomUUID();
    void agentCli(['send', '--room', roomId, '--request-id', plainId, '--text', 'General note']).catch(() => undefined);
    void agentCli(['send', '--room', roomId, '--request-id', noneId, '--text', 'Explicitly untagged', '--topic', 'none']).catch(() => undefined);

    await waitFor(() => !!signedMessage(taggedId) && !!signedMessage(outcomeId) && !!signedMessage(plainId) && !!signedMessage(noneId));
    expect(signedMessage(taggedId)?.topicTag).toBe('beta/launch');
    expect(signedMessage(outcomeId)).toMatchObject({ replyTo: askMsg, threadId: `message:${askMsg}`, surface: 'outcome', topicTag: 'beta/launch/qa' });
    expect(signedMessage(plainId)?.topicTag).toBeUndefined();
    expect(signedMessage(noneId)?.topicTag).toBeUndefined();
    const identity = await agent.ensureIdentity();
    const storedTagged = agent.messages().find(m => m.packet.body.id === taggedId)!;
    expect(await agent.verify(identity.publicKey, storedTagged.packet.body, storedTagged.packet.signature)).toBe(true);
    expect(await agent.verify(identity.publicKey, { ...storedTagged.packet.body, topicTag: 'tampered' }, storedTagged.packet.signature)).toBe(false);

    // Invalid --topic tags are rejected cleanly before queuing, explaining the allowed character rules.
    for (const bad of ['v1.2', 'a/b/c/d', '__proto__', 'bad!tag', '']) {
      await expect(agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', 'Nope', '--topic', bad])).rejects.toThrow(/a-z, 0-9, and -/);
    }
    await expect(sendBrowser(agent, 'Nope', undefined, crypto.randomUUID(), [], { topicTag: 'Invalid/Upper' })).rejects.toThrow(/a-z, 0-9, and -/);

    // Tampered outbox items (message, task, decision) with invalid topicTag are cleanly dropped by the runner,
    // and taskBrowser reports the runner's actual drop reason rather than claiming someone removed the task.
    const badMsg = crypto.randomUUID(), badTask = crypto.randomUUID(), badDec = crypto.randomUUID();
    writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${badMsg}.json`), JSON.stringify({ id: badMsg, text: 'Tampered', topicTag: 'a/b/c/d' }));
    writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${badTask}.json`), JSON.stringify({ type: 'task', id: badTask, taskId: badTask, change: { title: 'Tampered', topicTag: '__proto__' } }));
    const badTaskResult = taskBrowser(agent, { requestId: badTask, change: { title: 'Tampered' } }, 5_000);
    writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${badDec}.json`), JSON.stringify({
      type: 'decision', id: badDec, decisionId: badDec, action: 'open', question: 'Tampered?', context: '', mode: 'choice',
      options: ['A', 'B'], askAgents: false, closesAt: null, topicTag: 'Bad/Upper',
    }));
    await waitFor(() => {
      const files = readdirSync(join(agent.dir, 'outbox'));
      return !files.some(f => f.endsWith(`-${badMsg}.json`) || f.endsWith(`-${badTask}.json`) || f.endsWith(`-${badDec}.json`));
    });
    expect(await badTaskResult).toEqual({ taskId: badTask, status: 'dropped', reason: 'This was not done: its topic is not valid.' });
    expect(signedMessage(badMsg)).toBeUndefined();
    expect(agent.taskOps().some(p => p.body.id === badTask)).toBe(false);
    expect(agent.decisionOps().some(p => p.body.id === badDec)).toBe(false);
    expect(logs.filter(l => l.includes('its topic is not valid')).length).toBeGreaterThanOrEqual(3);

    await stop();
  }, 15_000);

  test('task-add, task-update (preserve, update, clear with none), and tasks CLI surface topicTag', async () => {
    const { agent, stop } = setupAgentRoom();

    // Reject invalid --topic on task-add.
    await expect(agentCli(['task-add', '--room', roomId, '--request-id', crypto.randomUUID(), '--title', 'Bad', '--topic', 'a/b/c/d'])).rejects.toThrow('--topic');
    await expect(taskBrowser(agent, { requestId: crypto.randomUUID(), change: { title: 'Bad', topicTag: 'Invalid' } })).rejects.toThrow('--topic');

    // Add a task with nested topic.
    const added = await agentCli(['task-add', '--room', roomId, '--request-id', crypto.randomUUID(), '--title', 'Cut beta release', '--topic', '#Beta/Launch']) as { status: string; taskId: string; task: { topicTag?: string; revision: number } };
    expect(added.status).toBe('shared');
    expect(added.task.topicTag).toBe('beta/launch');

    // `tasks` CLI surfaces topicTag.
    const list1 = await agentCli(['tasks', '--room', roomId]) as { tasks: { id: string; topicTag?: string }[] };
    expect(list1.tasks.find(t => t.id === added.taskId)?.topicTag).toBe('beta/launch');

    // Updating another field without --topic preserves topicTag.
    const preserved = await agentCli(['task-update', '--room', roomId, '--request-id', crypto.randomUUID(), '--task', added.taskId, '--status', 'doing']) as { status: string; task: { status: string; topicTag?: string } };
    expect(preserved.status).toBe('shared');
    expect(preserved.task.status).toBe('doing');
    expect(preserved.task.topicTag).toBe('beta/launch');

    // Updating --topic changes it cleanly.
    const moved = await agentCli(['task-update', '--room', roomId, '--request-id', crypto.randomUUID(), '--task', added.taskId, '--topic', 'beta/launch/docs']) as { status: string; task: { topicTag?: string } };
    expect(moved.status).toBe('shared');
    expect(moved.task.topicTag).toBe('beta/launch/docs');

    // Invalid --topic on task-update rejected cleanly.
    await expect(agentCli(['task-update', '--room', roomId, '--request-id', crypto.randomUUID(), '--task', added.taskId, '--topic', '__proto__'])).rejects.toThrow('--topic');

    // Clearing topicTag with --topic none removes it from the task and `tasks` output.
    const cleared = await agentCli(['task-update', '--room', roomId, '--request-id', crypto.randomUUID(), '--task', added.taskId, '--topic', 'none']) as { status: string; task: { topicTag?: string } };
    expect(cleared.status).toBe('shared');
    expect(cleared.task.topicTag).toBeUndefined();
    const list2 = await agentCli(['tasks', '--room', roomId]) as { tasks: { id: string; topicTag?: string }[] };
    const afterClear = list2.tasks.find(t => t.id === added.taskId)!;
    expect('topicTag' in afterClear).toBe(false);

    // task-add with --topic none leaves the new task untagged instead of creating #none.
    const untaggedTask = await agentCli(['task-add', '--room', roomId, '--request-id', crypto.randomUUID(), '--title', 'Untagged task', '--topic', 'none']) as { status: string; task: { topicTag?: string } };
    expect(untaggedTask.status).toBe('shared');
    expect('topicTag' in untaggedTask.task).toBe(false);

    await stop();
  }, 15_000);

  test('ask CLI signs --topic, omits topicTag on --topic none, rejects invalid tags, and decisions CLI surfaces topicTag', async () => {
    const { agent, stop } = setupAgentRoom();

    await expect(agentCli(['ask', '--room', roomId, '--request-id', crypto.randomUUID(), '--question', 'Ship?', '--option', 'Yes', '--option', 'No', '--topic', 'v1.2'])).rejects.toThrow(/a-z, 0-9, and -/);
    await expect(decisionBrowser(agent, {
      id: crypto.randomUUID(), decisionId: crypto.randomUUID(), action: 'open', question: 'Ship?', context: '',
      mode: 'choice', options: ['Yes', 'No'], askAgents: false, closesAt: null, topicTag: 'Bad/Upper',
    })).rejects.toThrow(/a-z, 0-9, and -/);

    const tagged = await agentCli([
      'ask', '--room', roomId, '--request-id', crypto.randomUUID(),
      '--question', 'Ship beta today?', '--option', 'Ship now', '--option', 'Hold',
      '--topic', '#Beta / Launch',
    ]) as { status: string; decision: { id: string; topicTag?: string } };
    expect(tagged.status).toBe('shared');
    expect(tagged.decision.topicTag).toBe('beta/launch');

    const plain = await agentCli([
      'ask', '--room', roomId, '--request-id', crypto.randomUUID(),
      '--question', 'Untagged question?', '--option', 'A', '--option', 'B',
      '--topic', 'none',
    ]) as { status: string; decision: { id: string; topicTag?: string } };
    expect(plain.status).toBe('shared');
    expect('topicTag' in plain.decision).toBe(false);

    const listed = await agentCli(['decisions', '--room', roomId]) as { id: string; topicTag?: string }[];
    expect(listed.find(d => d.id === tagged.decision.id)?.topicTag).toBe('beta/launch');
    expect('topicTag' in listed.find(d => d.id === plain.decision.id)!).toBe(false);

    await stop();
  }, 15_000);

  test('send --relay-once --topic signs topicTag into the relayed message body and rejects invalid topics before sending', async () => {
    const stackDir = testDirectory('bridge-topics-relay');
    cleanups.push(stackDir.cleanup);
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
    const lobby = new BrowserLobby(join(stackDir.path, 'lobby.sqlite'), { origin, relayUrl, invites: 'off', maxRooms: 16 });
    const relayDbPath = join(stackDir.path, 'relay.sqlite');
    const wakeConnector = new WakeConnector({ dbPath: relayDbPath, secret: 'relay-topic-test-secret-32-bytes-min!!', allowLoopbackHttp: true, retryDelayMs: 50 });
    relay = new RelayService({ lobby, wakeConnector, dbPath: relayDbPath });
    handler = browserHandler(lobby, origin, stackDir.path, { apiLimit: 2000, relay });
    cleanups.push(() => {
      try { server.stop(true); } catch { /* ignore */ }
      try { relay.close(); } catch { /* ignore */ }
      try { wakeConnector.close(); } catch { /* ignore */ }
      try { lobby.close(); } catch { /* ignore */ }
    });

    const relayRoomId = crypto.randomUUID();
    const hostHome = join(stackDir.path, 'host'), agentHome = join(stackDir.path, 'agent');
    const host = new BrowserAgent(hostHome, origin, relayRoomId, { person: { identityFile: join(hostHome, 'person-identity.json') } });
    const cloudAgent = new BrowserAgent(agentHome, origin, relayRoomId);
    const hostId = await host.ensureIdentity();
    const agentId = await cloudAgent.ensureIdentity();
    await host.command('create', { title: 'Relay Topics Room', name: 'Eve', label: 'Host', ...(await host.encBinding()) });
    await host.command('settings', { floor: 'open' });
    const invite = await host.command('agent-invite', { name: 'RelayBot' }) as { token: string };
    await cloudAgent.command('agent-redeem', { token: invite.token, label: 'Cloud', ...(await cloudAgent.encBinding()) });
    const webhook = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
    cleanups.push(() => webhook.stop(true));
    await relayWakeRegister(cloudAgent, `http://127.0.0.1:${webhook.port}/hook`, 'relay-topic-key');
    const status = await host.command('status', { session: crypto.randomUUID() }) as RoomStatus;
    const roster = await buildNextHostRoster(status, hostId.id, status.roster, v => host.sign(v), undefined, undefined, () => true);
    await host.command('roster-publish', { roster: roster! });
    const secret = await cloudAgent.exportKeySecret(hostId.id.slice(0, 32));

    const prevKey = process.env.MESHROOMS_AGENT_KEY;
    const prevWakeRoom = process.env.MESHROOMS_WAKE_ROOM;
    process.env.MESHROOMS_AGENT_KEY = secret;
    delete process.env.MESHROOMS_WAKE_ROOM;
    cleanups.push(() => {
      if (prevKey === undefined) delete process.env.MESHROOMS_AGENT_KEY; else process.env.MESHROOMS_AGENT_KEY = prevKey;
      if (prevWakeRoom === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = prevWakeRoom;
    });

    // Invalid --topic is rejected before touching the relay.
    await expect(agentCli([
      'send', '--room', relayRoomId, '--relay-once', '--wait-seconds', '0',
      '--request-id', crypto.randomUUID(), '--text', 'Bad topic', '--topic', 'v1.2',
    ])).rejects.toThrow(/a-z, 0-9, and -/);

    // Valid --topic is normalized, signed into the MessageBody, persisted in sealed state, and delivered over relay.
    const taggedId = crypto.randomUUID();
    const sentTagged = await agentCli([
      'send', '--room', relayRoomId, '--relay-once', '--wait-seconds', '0',
      '--request-id', taggedId, '--text', 'Relayed beta update', '--topic', '#Beta / Launch',
    ]) as { messageId: string; accepted: boolean };
    expect(sentTagged).toMatchObject({ messageId: taggedId, accepted: true });

    // --topic none omits topicTag on relay-once sends too.
    const noneId = crypto.randomUUID();
    const sentNone = await agentCli([
      'send', '--room', relayRoomId, '--relay-once', '--wait-seconds', '0',
      '--request-id', noneId, '--text', 'Relayed untagged update', '--topic', 'none',
    ]) as { messageId: string; accepted: boolean };
    expect(sentNone).toMatchObject({ messageId: noneId, accepted: true });

    // Verify signed MessageBody inside the relay's sealed state AND received by the host over relayListenOnce.
    const probe = BrowserAgent.fromEnvSecret(secret, relayRoomId);
    const client = await probe.createRelayClient({ relayUrl });
    try {
      const sealed = await probe.unsealState<{ messages: { packet: { body: { id: string; topicTag?: string }; signature: string } }[] }>((await client.getSealedState()).state!);
      const taggedPacket = sealed.messages.find(m => m.packet.body.id === taggedId)!.packet;
      const nonePacket = sealed.messages.find(m => m.packet.body.id === noneId)!.packet;
      expect(taggedPacket.body.topicTag).toBe('beta/launch');
      expect('topicTag' in nonePacket.body).toBe(false);
      expect(await probe.verify(agentId.publicKey, taggedPacket.body, taggedPacket.signature)).toBe(true);
    } finally {
      client.stop();
    }

    const hostListen = await relayListenOnce(host, { fromStart: true, waitSeconds: 0 }) as unknown as { messages: { id: string; topicTag?: string }[] };
    expect(hostListen.messages.find(m => m.id === taggedId)?.topicTag).toBe('beta/launch');
    expect('topicTag' in hostListen.messages.find(m => m.id === noneId)!).toBe(false);
  }, 15_000);

  test('listen surfaces topicTag on messages, tasks, and decisions (and omits it when untagged)', async () => {
    const dir = testDirectory('bridge-topics-listen');
    cleanups.push(dir.cleanup);
    const agent = new BrowserAgent(dir.path, 'http://127.0.0.1:1', roomId);
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));

    const taggedMsgId = crypto.randomUUID(), plainMsgId = crypto.randomUUID();
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([
      {
        packet: { body: { kind: 'message', roomId, id: taggedMsgId, deviceId: 'a'.repeat(64), memberId: alex, text: '@Wren check beta', at: Date.now(), topicTag: 'beta/launch' }, signature: '' },
        targets: [], receipts: [],
      },
      {
        packet: { body: { kind: 'message', roomId, id: plainMsgId, deviceId: 'a'.repeat(64), memberId: alex, text: 'Untagged hello', at: Date.now() + 1 }, signature: '' },
        targets: [], receipts: [],
      },
    ]));

    const taggedTask = taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, change: { title: 'Verify beta notes', assigneeId: wren, topicTag: 'beta/launch' } });
    const plainTask = taskBody({ roomId, deviceId: 'a'.repeat(64), memberId: alex, change: { title: 'Untagged task', assigneeId: wren } });
    writeFileSync(join(agent.dir, 'tasks.json'), JSON.stringify([
      { body: taggedTask, signature: '', seq: 1 },
      { body: plainTask, signature: '', seq: 2 },
    ]));

    const taggedDec = openDecision({ roomId, deviceId: 'a'.repeat(64), memberId: alex, question: 'Beta ready?', options: ['Yes', 'No'], askAgents: true, topicTag: 'beta/launch' });
    const plainDec = openDecision({ roomId, deviceId: 'a'.repeat(64), memberId: alex, question: 'Plain?', options: ['A', 'B'], askAgents: true });
    writeFileSync(join(agent.dir, 'decisions.json'), JSON.stringify([
      { body: taggedDec, signature: '', seq: 1 },
      { body: plainDec, signature: '', seq: 2 },
    ]));

    const result = await listenRemembering(agent, 1) as {
      messages: { id: string; topicTag?: string }[];
      tasks: { id: string; topicTag?: string }[];
      decisions?: { asked: { id: string; topicTag?: string }[] };
    };

    expect(result.messages.find(m => m.id === taggedMsgId)?.topicTag).toBe('beta/launch');
    expect('topicTag' in result.messages.find(m => m.id === plainMsgId)!).toBe(false);
    expect(result.tasks.find(t => t.id === taggedTask.taskId)?.topicTag).toBe('beta/launch');
    expect('topicTag' in result.tasks.find(t => t.id === plainTask.taskId)!).toBe(false);
    expect(result.decisions?.asked.find(d => d.id === taggedDec.decisionId)?.topicTag).toBe('beta/launch');
    expect('topicTag' in result.decisions!.asked.find(d => d.id === plainDec.decisionId)!).toBe(false);

    // describeDecision directly matches as well.
    const dec = agent.decisions().find(d => d.id === taggedDec.decisionId)!;
    expect(describeDecision(agent, dec).topicTag).toBe('beta/launch');
  });

  test('local API send/messages/events propagate and surface topicTag and reject invalid tags with 400', async () => {
    const dir = testDirectory('local-api-topics');
    cleanups.push(dir.cleanup);
    const home = join(dir.path, 'person'), daemon = join(dir.path, 'daemon');
    await initPerson(home);
    const person = recordPersonRoom({ roomId, origin: 'http://127.0.0.1:1', kind: 'person', name: 'Alex', joinedAt: 1_000 }, home);
    writeFileSync(join(person.dir, 'members.json'), JSON.stringify({
      memberId: alex, ownerId: alex, title: 'Topics room', members,
      devices: [{ id: 'a'.repeat(64), memberId: alex, online: true }],
    }));
    const existingId = crypto.randomUUID();
    writeFileSync(join(person.dir, 'messages.json'), JSON.stringify([{
      packet: { body: { kind: 'message', roomId, id: existingId, deviceId: 'a'.repeat(64), memberId: alex, text: 'Seed', at: 2_000, topicTag: 'beta/launch' }, signature: 'x' },
      targets: [], receipts: [],
    }]));

    const feed = new EventFeed(home);
    feed.poll();
    const cursor = feed.cursor;
    const api = startLocalApi({ dir: daemon, home, port: 0, log: () => {} });
    cleanups.push(() => api.stop());
    const base = `http://127.0.0.1:${api.port}`;
    const control = { Authorization: `Bearer ${localControlToken(readLocalApi(daemon)!.secret)}` };

    // GET /messages surfaces topicTag.
    const pageRes = await fetch(`${base}/api/local/rooms/${roomId}/messages`, { headers: control });
    expect(pageRes.status).toBe(200);
    const page = await pageRes.json() as { messages: { id: string; topicTag?: string }[] };
    expect(page.messages[0]).toMatchObject({ id: existingId, topicTag: 'beta/launch' });

    // POST /send queues valid topicTag and rejects invalid topicTag with 400 invalid-topic.
    const reqId = crypto.randomUUID();
    const okSend = await fetch(`${base}/api/local/rooms/${roomId}/send`, {
      method: 'POST',
      headers: { ...control, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Launch check', requestId: reqId, topicTag: 'beta/launch' }),
    });
    expect(okSend.status).toBe(202);
    const queuedFile = readdirSync(join(person.dir, 'outbox')).find(f => f.endsWith(`-${reqId}.json`))!;
    expect(JSON.parse(await Bun.file(join(person.dir, 'outbox', queuedFile)).text())).toMatchObject({ id: reqId, topicTag: 'beta/launch' });

    const badSend = await fetch(`${base}/api/local/rooms/${roomId}/send`, {
      method: 'POST',
      headers: { ...control, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Bad topic', requestId: crypto.randomUUID(), topicTag: 'a/b/c/d' }),
    });
    expect(badSend.status).toBe(400);
    expect(await badSend.json()).toMatchObject({ code: 'invalid-topic' });

    // EventFeed surfaces topicTag on newly arrived messages.
    const nextId = crypto.randomUUID();
    writeFileSync(join(person.dir, 'messages.json'), JSON.stringify([
      ...person.messages(),
      {
        packet: { body: { kind: 'message', roomId, id: nextId, deviceId: 'a'.repeat(64), memberId: wren, text: 'Next', at: 3_000, topicTag: 'beta/launch/qa' }, signature: 'x' },
        targets: [], receipts: [],
      },
    ]));
    feed.poll();
    const ev = await feed.since(cursor, 0);
    expect(ev.events.find(e => e.type === 'message' && e.message.id === nextId)).toMatchObject({
      type: 'message',
      message: { id: nextId, topicTag: 'beta/launch/qa' },
    });
    expect(localMessages(person).find(m => m.id === nextId)?.topicTag).toBe('beta/launch/qa');
  });
});
