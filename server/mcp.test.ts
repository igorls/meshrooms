/**
 * The Meshrooms MCP server: the tool list, the pinning, the wake-folder limit and the wake-mode
 * refusals. These are the properties a confined wake depends on, so they are asserted rather than
 * assumed.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MCP_TOOLS, PROTOCOL_VERSION, TOOL_SCHEMAS, handleMessage, mcpTools, toolArgv } from './mcp';
import { RUNNER_ALIVE, writeVfsConfig } from './browser-agent';
import { FORBIDDEN_TOOLSET_PREFIXES, HERMES_ROOM_TOOLS, HERMES_TOOLSET, harnessInvocation, hermesRoomTools, hermesToolsProblem, nonRoomTools, readHarnessOutput, toolsetNameProblem } from './agent-watch';

/** A synthetic fixture. Never a real room id: room ids are not ours to publish. */
const ROOM = '00000000-0000-4000-8000-000000000001';
/** A dispatcher that only records; it never touches a room. */
const recorder = () => { const calls: string[][] = []; return { calls, call: async (argv: string[]) => { calls.push(argv); return { ok: true }; } }; };

describe('MCP server — the tool list', () => {
  test('exposes exactly the wake subcommands, and nothing else', async () => {
    // When VFS is explicitly disabled: exposes the 21 base room wake tools (VFS omitted).
    const baseOut: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, vfsEnabled: false, call: recorder().call });
    expect(baseOut.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'listen', 'send', 'react', 'claim', 'tasks', 'task-add', 'task-update', 'decisions', 'vote', 'ask', 'decision-wait',
      'ask_operator', 'operator_request_wait', 'cancel_operator_request',
      'attachment', 'status',
      'role-status', 'topic-assign', 'topic-merge', 'topic-undo',
      'wake_needs_owner',
    ]);

    // Default (VFS enabled by default): exposes all 29 room wake subcommands (base + 8 VFS tools).
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, call: recorder().call });
    const names = out.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual([
      'listen', 'send', 'react', 'claim', 'tasks', 'task-add', 'task-update', 'decisions', 'vote', 'ask', 'decision-wait',
      'ask_operator', 'operator_request_wait', 'cancel_operator_request',
      'attachment', 'status',
      'role-status', 'topic-assign', 'topic-merge', 'topic-undo',
      'wake_needs_owner',
      'vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete',
    ]);
    // The commands that must never be reachable from a room: they are operator-only, and exposing
    // them would let room text reconfigure or stop the agent.
    for (const forbidden of ['connect', 'watch', 'watch-stop', 'stop', 'profile', 'avatar', 'rooms', 'run', 'mcp', 'listen-loop', 'role-opt-in', 'reanchor']) {
      expect(names).not.toContain(forbidden);
    }
  });

  test('every tool has a title, a description and a closed schema', async () => {
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, call: recorder().call });
    for (const tool of out.result.tools) {
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe('object');
      // additionalProperties:false means a model cannot smuggle an unknown flag through.
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  test('initializes with the protocol version and a server name', async () => {
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION } }, { room: ROOM });
    expect(out.result.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(out.result.serverInfo.name).toBe('meshrooms');
    expect(out.result.capabilities.tools).toBeDefined();
  });
});

describe('MCP server — the room is pinned', () => {
  test('no tool schema takes a room, so a call cannot reach another room', async () => {
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, call: recorder().call });
    for (const tool of out.result.tools) {
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('room');
    }
  });

  test('every generated command line carries the pinned room', () => {
    for (const tool of MCP_TOOLS) expect(toolArgv(tool, {}, ROOM)).toContain(ROOM);
  });

  test('an argument named room is ignored, not passed through', () => {
    const argv = toolArgv('status', { room: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }, ROOM);
    expect(argv).not.toContain('ffffffff-ffff-4fff-8fff-ffffffffffff');
    expect(argv.filter(a => a === ROOM)).toHaveLength(1);
  });

  test('the room argument is placed after --room, never as a bare value', () => {
    const cliNameFor = (t: string) =>
      t === 'ask_operator' ? 'ask-operator'
        : t === 'operator_request_wait' ? 'operator-request-wait'
          : t === 'cancel_operator_request' ? 'operator-request-cancel'
            : t === 'wake_needs_owner' ? 'wake-needs-owner'
              : t;
    for (const tool of MCP_TOOLS) {
      const argv = toolArgv(tool, {}, ROOM);
      expect(argv[0]).toBe(cliNameFor(tool));
      expect(argv[1]).toBe('--room');
      expect(argv[2]).toBe(ROOM);
    }
  });
});

describe('MCP server — the wake folder is the only place files may come from', () => {
  test('attachment offers no --out, so it cannot choose a destination', () => {
    const argv = toolArgv('attachment', { id: 'x' }, ROOM);
    expect(argv).not.toContain('--out');
  });

  test('status offers no --note, which would be a way to speak without being addressed', () => {
    expect(Object.keys(TOOL_SCHEMAS.status.schema.properties)).toHaveLength(0);
    // Even if a model invents the argument, the CLI's wake guard refuses it.
    expect(toolArgv('status', { note: 'hello room' } as Record<string, unknown>, ROOM)).not.toContain('--note');
  });

  test('a refusal from the guard is returned as a result the model can read, not a protocol error', async () => {
    // A wake's guard can refuse for many reasons; the server's job is to pass the message through as a
    // tool RESULT the model can read, never as a crash and never as a protocol error.
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send', arguments: { request_id: '3f2a9c1e-0000-4000-8000-000000000001', text: 'hello' } } },
      { room: ROOM, call: async () => { throw new Error('During a wake, files must be in the wake folder: write the file there first.'); } });
    expect(out.error).toBeUndefined();
    expect(out.result.isError).toBe(true);
    expect(out.result.content[0].text).toContain('wake folder');
  });

  test('send advertises no file inputs, because a wake has no file tools', () => {
    // The decision: the MCP server exists for harnesses WITHOUT file tools, so advertising text_file or
    // attach only invites refusals. The CLI keeps them. If an MCP harness with file tools appears, they
    // come back behind a flag.
    const send = TOOL_SCHEMAS.send;
    const props = Object.keys(send.schema.properties ?? {});
    expect(props).toContain('text');
    expect(props).not.toContain('text_file');
    expect(props).not.toContain('attach');
    // And the command line must not carry them either, whoever sends them.
    const argv = toolArgv('send', { request_id: 'id', text: 'hi', text_file: '/x', attach: ['/y'] } as Record<string, unknown>, ROOM);
    expect(argv).not.toContain('--text-file');
    expect(argv).not.toContain('--attach');
  });

  test('send passes an outcome or needs-human surface and a thread through as flags, and refuses any other surface', () => {
    const asked = '3f2a9c1e-0000-4000-8000-000000000002';
    expect(toolArgv('send', { request_id: 'id', text: 'done', reply_to: asked, surface: 'outcome' }, ROOM)).toContain('--outcome');
    const human = toolArgv('send', { request_id: 'id', text: 'which one?', reply_to: asked, surface: 'needs-human', thread: `message:${asked}` }, ROOM);
    expect(human).toContain('--needs-human');
    expect(human.slice(human.indexOf('--thread'), human.indexOf('--thread') + 2)).toEqual(['--thread', `message:${asked}`]);
    expect(toolArgv('send', { request_id: 'id', text: 'hi' }, ROOM)).not.toContain('--outcome');
    expect(() => toolArgv('send', { request_id: 'id', text: 'hi', surface: 'thread' }, ROOM)).toThrow('surface');
    expect(TOOL_SCHEMAS.send.description).toContain('outcome');
  });

  test('attachment says it saves into the wake folder and returns the path', () => {
    const d = TOOL_SCHEMAS.attachment.description;
    expect(d).toContain('wake folder');
    expect(d).toContain('path');
  });
});

describe('MCP server — vote and task-update parameters, and unsafe/extra inputs', () => {
  const REQ = '3f2a9c1e-0000-4000-8000-000000000010';
  const DEC = '3f2a9c1e-0000-4000-8000-000000000020';
  const MSG = '3f2a9c1e-0000-4000-8000-000000000030';
  const TASK = '3f2a9c1e-0000-4000-8000-000000000040';

  test('vote advertises optional reply_to and wires --reply-to through toolArgv and tools/call', async () => {
    const schema = TOOL_SCHEMAS.vote.schema;
    expect(schema.properties).toHaveProperty('reply_to');
    expect(schema.required).not.toContain('reply_to');
    expect(schema.additionalProperties).toBe(false);

    expect(toolArgv('vote', { request_id: REQ, decision: DEC, option: 'opt-1', comment: 'looks good', reply_to: MSG }, ROOM))
      .toEqual(['vote', '--room', ROOM, '--request-id', REQ, '--decision', DEC, '--option', 'opt-1', '--comment', 'looks good', '--reply-to', MSG]);
    expect(toolArgv('vote', { request_id: REQ, decision: DEC, option: 'opt-1' }, ROOM)).not.toContain('--reply-to');

    const rec = recorder();
    const out: any = await handleMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'vote', arguments: { request_id: REQ, decision: DEC, option: 'opt-1', reply_to: MSG } },
    }, { room: ROOM, call: rec.call });
    expect(out.error).toBeUndefined();
    expect(out.result.isError).toBeUndefined();
    expect(rec.calls).toEqual([['vote', '--room', ROOM, '--request-id', REQ, '--decision', DEC, '--option', 'opt-1', '--reply-to', MSG]]);
  });

  test('task-update advertises optional issue and wires --issue for linking and unlinking', async () => {
    const schema = TOOL_SCHEMAS['task-update'].schema;
    expect(schema.properties).toHaveProperty('issue');
    expect(schema.required).not.toContain('issue');
    expect(schema.additionalProperties).toBe(false);

    expect(toolArgv('task-update', { request_id: REQ, task: TASK, revision: 2, status: 'doing', issue: 'owner/repo#42' }, ROOM))
      .toEqual(['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--revision', '2', '--status', 'doing', '--issue', 'owner/repo#42']);
    expect(toolArgv('task-update', { request_id: REQ, task: TASK, issue: 'https://github.com/owner/repo/issues/42' }, ROOM))
      .toEqual(['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--issue', 'https://github.com/owner/repo/issues/42']);
    expect(toolArgv('task-update', { request_id: REQ, task: TASK, issue: 'none' }, ROOM))
      .toEqual(['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--issue', 'none']);
    expect(toolArgv('task-update', { request_id: REQ, task: TASK, status: 'done' }, ROOM)).not.toContain('--issue');

    const rec = recorder();
    for (const issue of ['owner/repo#42', 'none']) {
      const out: any = await handleMessage({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'task-update', arguments: { request_id: REQ, task: TASK, issue } },
      }, { room: ROOM, call: rec.call });
      expect(out.error).toBeUndefined();
      expect(out.result.isError).toBeUndefined();
    }
    expect(rec.calls).toEqual([
      ['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--issue', 'owner/repo#42'],
      ['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--issue', 'none'],
    ]);
  });

  test('send, task-add, task-update, and ask advertise optional topic and wire --topic through toolArgv and tools/call', async () => {
    for (const tool of ['send', 'task-add', 'task-update', 'ask'] as const) {
      const schema = TOOL_SCHEMAS[tool].schema;
      expect(schema.properties).toHaveProperty('topic');
      expect(schema.required).not.toContain('topic');
      expect(schema.additionalProperties).toBe(false);
    }

    expect(toolArgv('send', { request_id: REQ, text: 'hello', topic: 'beta/launch' }, ROOM))
      .toEqual(['send', '--room', ROOM, '--request-id', REQ, '--text', 'hello', '--topic', 'beta/launch']);
    expect(toolArgv('send', { request_id: REQ, text: 'hello' }, ROOM)).not.toContain('--topic');

    expect(toolArgv('task-add', { request_id: REQ, title: 'Ship', topic: 'beta/launch' }, ROOM))
      .toEqual(['task-add', '--room', ROOM, '--request-id', REQ, '--title', 'Ship', '--topic', 'beta/launch']);
    expect(toolArgv('task-add', { request_id: REQ, title: 'Ship' }, ROOM)).not.toContain('--topic');

    expect(toolArgv('task-update', { request_id: REQ, task: TASK, status: 'doing', topic: 'beta/launch' }, ROOM))
      .toEqual(['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--status', 'doing', '--topic', 'beta/launch']);
    expect(toolArgv('task-update', { request_id: REQ, task: TASK, topic: 'none' }, ROOM))
      .toEqual(['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--topic', 'none']);
    expect(toolArgv('task-update', { request_id: REQ, task: TASK, status: 'done' }, ROOM)).not.toContain('--topic');

    expect(toolArgv('ask', { request_id: REQ, question: 'Ship?', options: ['Yes', 'No'], topic: 'beta/launch' }, ROOM))
      .toEqual(['ask', '--room', ROOM, '--request-id', REQ, '--question', 'Ship?', '--option', 'Yes', '--option', 'No', '--topic', 'beta/launch']);
    expect(toolArgv('ask', { request_id: REQ, question: 'Ship?', options: ['Yes', 'No'] }, ROOM)).not.toContain('--topic');

    const rec = recorder();
    for (const [name, arguments_] of [
      ['send', { request_id: REQ, text: 'hi', topic: 'beta/launch' }],
      ['task-add', { request_id: REQ, title: 'Cut beta', topic: 'beta/launch' }],
      ['task-update', { request_id: REQ, task: TASK, topic: 'none' }],
      ['ask', { request_id: REQ, question: 'Ship?', options: ['Yes', 'No'], topic: 'beta/launch' }],
    ] as const) {
      const out: any = await handleMessage({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: arguments_ },
      }, { room: ROOM, call: rec.call });
      expect(out.error).toBeUndefined();
      expect(out.result.isError).toBeUndefined();
    }
    expect(rec.calls).toEqual([
      ['send', '--room', ROOM, '--request-id', REQ, '--text', 'hi', '--topic', 'beta/launch'],
      ['task-add', '--room', ROOM, '--request-id', REQ, '--title', 'Cut beta', '--topic', 'beta/launch'],
      ['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK, '--topic', 'none'],
      ['ask', '--room', ROOM, '--request-id', REQ, '--question', 'Ship?', '--option', 'Yes', '--option', 'No', '--topic', 'beta/launch'],
    ]);
  });

  test('additional/unknown properties are never forwarded to argv', () => {
    expect(toolArgv('vote', { request_id: REQ, decision: DEC, option: 'opt-1', room: 'other', comment_file: '/etc/passwd', extra: 'x' }, ROOM))
      .toEqual(['vote', '--room', ROOM, '--request-id', REQ, '--decision', DEC, '--option', 'opt-1']);
    expect(toolArgv('task-update', { request_id: REQ, task: TASK, room: 'other', notes_file: '/etc/passwd', extra: 'x' }, ROOM))
      .toEqual(['task-update', '--room', ROOM, '--request-id', REQ, '--task', TASK]);
    // tasks and status do not accept --all (only decisions does).
    expect(toolArgv('tasks', { all: true }, ROOM)).toEqual(['tasks', '--room', ROOM]);
    expect(toolArgv('status', { all: true, note: 'hi' }, ROOM)).toEqual(['status', '--room', ROOM]);
    expect(toolArgv('decisions', { all: true }, ROOM)).toEqual(['decisions', '--room', ROOM, '--all']);
    expect(toolArgv('decisions', { all: 'false' }, ROOM)).toEqual(['decisions', '--room', ROOM]);
    expect(toolArgv('listen', { peek: 'false' }, ROOM)).toEqual(['listen', '--room', ROOM]);
    expect(toolArgv('attachment', { id: 'a1', out: '/tmp/escape' }, ROOM)).toEqual(['attachment', '--room', ROOM, '--id', 'a1']);
    // The message the attachment id belongs to goes through as --message: a message id, or the <device id>:<message id>
    // listen gives as messageKey, and nothing else.
    const message = '0B6F7C1E-52D4-4E0A-9C55-3F1E8A7D2B10', sender = 'AB'.repeat(32);
    expect(toolArgv('attachment', { id: 'a1', message }, ROOM)).toEqual(['attachment', '--room', ROOM, '--id', 'a1', '--message', message.toLowerCase()]);
    expect(toolArgv('attachment', { id: 'a1', message: ` ${sender}:${message} ` }, ROOM)).toEqual(['attachment', '--room', ROOM, '--id', 'a1', '--message', `${sender}:${message}`.toLowerCase()]);
    for (const junk of ['the first one', `${sender}:the first one`, `${sender.slice(1)}:${message}`, `${'g'.repeat(64)}:${message}`, `:${message}`, `${sender}:${message}:${message}`, `${sender}:${message} --out /tmp/escape`, `${message}
--out`, 7, { id: message }])
      expect(() => toolArgv('attachment', { id: 'a1', message: junk }, ROOM)).toThrow('message must be a message id from listen, or the messageKey listen shows for it (<device id>:<message id>).');
    expect(TOOL_SCHEMAS.attachment.schema.properties).toHaveProperty('message');
    expect(TOOL_SCHEMAS.attachment.schema.properties.message).toMatchObject({ description: expect.stringContaining('messageKey') });
  });

  test('stdin "-" is refused on every TEXT_OPTIONS field, and non-array options or non-object arguments are rejected', async () => {
    const stdinCases: [Parameters<typeof toolArgv>[0], Record<string, unknown>][] = [
      ['send', { request_id: REQ, text: '-' }],
      ['send', { request_id: REQ, text: ' - ' }],
      ['task-add', { request_id: REQ, title: 't', notes: '-' }],
      ['task-update', { request_id: REQ, task: TASK, notes: '-' }],
      ['vote', { request_id: REQ, decision: DEC, option: 'opt-1', comment: '-' }],
      ['ask', { request_id: REQ, question: '-', options: ['a', 'b'] }],
      ['ask', { request_id: REQ, question: 'q', options: ['a', 'b'], context: ' - ' }],
    ];
    for (const [tool, args] of stdinCases) {
      expect(() => toolArgv(tool, args, ROOM)).toThrow('stdin');
      const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }, { room: ROOM, call: recorder().call });
      expect(out.error).toBeUndefined();
      expect(out.result.isError).toBe(true);
      expect(out.result.content[0].text).toContain('stdin');
    }

    const badOptions: any = await handleMessage({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'ask', arguments: { request_id: REQ, question: 'q', options: 'ab' } },
    }, { room: ROOM, call: recorder().call });
    expect(badOptions.result.isError).toBe(true);
    expect(badOptions.result.content[0].text).toContain('--option');

    const badArgs: any = await handleMessage({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'status', arguments: ['--room', 'other'] },
    }, { room: ROOM, call: recorder().call });
    expect(badArgs.error.code).toBe(-32602);
  });
});

describe('MCP server — Room VFS tools (pinning, inline payloads, validation, confinement)', () => {
  const REQ = '3f2a9c1e-0000-4000-8000-000000000050';
  const NODE = '3f2a9c1e-0000-4000-8000-000000000060';
  const COMMIT = '3f2a9c1e-0000-4000-8000-000000000070';
  const MSG = '3f2a9c1e-0000-4000-8000-000000000080';
  const VFS_TOOLS = ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete'] as const;
  const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

  test('all 8 VFS tools have closed schemas with no room or host file path inputs', () => {
    for (const name of VFS_TOOLS) {
      const schema = TOOL_SCHEMAS[name].schema;
      const props = Object.keys(schema.properties ?? {});
      expect(schema.additionalProperties).toBe(false);
      expect(props).not.toContain('room');
      expect(props).not.toContain('text_file');
      expect(props).not.toContain('content_file');
      expect(props).not.toContain('edits_file');
      expect(props).not.toContain('patch_file');
      expect(props).not.toContain('out');
    }
    // F1 + F8: canonical §7.1 schema fields & required bounds
    expect(Object.keys(TOOL_SCHEMAS['vfs-list'].schema.properties)).toEqual(['prefix', 'include_deleted']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-read'].schema.properties)).toEqual(['path', 'node_id', 'rev', 'start_line', 'end_line', 'max_bytes']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-write'].schema.properties)).toEqual(['request_id', 'path', 'node_id', 'content', 'base_rev', 'create_only', 'summary', 'reply_to']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-patch'].schema.properties)).toEqual(['request_id', 'path', 'node_id', 'base_rev', 'edits', 'summary', 'reply_to']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-history'].schema.properties)).toEqual(['path', 'node_id', 'limit', 'before']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-diff'].schema.properties)).toEqual(['path', 'node_id', 'from', 'to', 'context_lines']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-revert'].schema.properties)).toEqual(['request_id', 'path', 'node_id', 'to_rev', 'base_rev', 'summary', 'reply_to']);
    expect(Object.keys(TOOL_SCHEMAS['vfs-delete'].schema.properties)).toEqual(['request_id', 'path', 'node_id', 'base_rev', 'summary', 'reply_to']);
  });

  test('all 8 VFS tools build exact pinned canonical §7.1 CLI argv and auto-generate request_id UUID on mutations when omitted', async () => {
    expect(toolArgv('vfs-list', { prefix: 'specs/', include_deleted: true }, ROOM))
      .toEqual(['vfs-list', '--room', ROOM, '--prefix', 'specs/', '--include-deleted']);
    expect(toolArgv('vfs-list', {}, ROOM)).toEqual(['vfs-list', '--room', ROOM]);

    expect(toolArgv('vfs-read', { path: 'specs/api.md', rev: 'f:0123456789abcdef', start_line: 10, end_line: 25, max_bytes: 4096 }, ROOM))
      .toEqual(['vfs-read', '--room', ROOM, '--path', 'specs/api.md', '--rev', 'f:0123456789abcdef', '--start-line', '10', '--end-line', '25', '--max-bytes', '4096']);
    expect(toolArgv('vfs-read', { node_id: NODE }, ROOM))
      .toEqual(['vfs-read', '--room', ROOM, '--node-id', NODE]);

    // Explicit request_id is preserved; create_only and base_rev map cleanly.
    expect(toolArgv('vfs-write', { request_id: REQ, path: 'notes.md', content: '# Hello\nworld', base_rev: 'f:aaaa1111bbbb2222', summary: 'update notes', reply_to: MSG }, ROOM))
      .toEqual(['vfs-write', '--room', ROOM, '--request-id', REQ, '--path', 'notes.md', '--content', '# Hello\nworld', '--base-rev', 'f:aaaa1111bbbb2222', '--summary', 'update notes', '--reply-to', MSG]);
    expect(toolArgv('vfs-write', { request_id: REQ, path: 'new.md', content: 'brand new', create_only: true }, ROOM))
      .toEqual(['vfs-write', '--room', ROOM, '--request-id', REQ, '--path', 'new.md', '--content', 'brand new', '--create-only']);

    for (const mut of ['vfs-write', 'vfs-patch', 'vfs-revert', 'vfs-delete'] as const) {
      const autoArgv = toolArgv(mut, {}, ROOM);
      const reqIdx = autoArgv.indexOf('--request-id');
      expect(reqIdx).toBeGreaterThanOrEqual(3);
      expect(autoArgv[reqIdx + 1]).toMatch(UUID_RE);
    }

    const edits = [{ op: 'replace', old: 'draft', new: 'final', before: 'Status: ' }];
    expect(toolArgv('vfs-patch', { request_id: REQ, node_id: NODE, base_rev: 'f:1111222233334444', edits, summary: 'finalize', reply_to: MSG }, ROOM))
      .toEqual(['vfs-patch', '--room', ROOM, '--request-id', REQ, '--node-id', NODE, '--base-rev', 'f:1111222233334444', '--edits', JSON.stringify(edits), '--summary', 'finalize', '--reply-to', MSG]);

    expect(toolArgv('vfs-history', { path: 'notes.md', limit: 20, before: COMMIT }, ROOM))
      .toEqual(['vfs-history', '--room', ROOM, '--path', 'notes.md', '--limit', '20', '--before', COMMIT]);

    expect(toolArgv('vfs-diff', { path: 'notes.md', from: 'prev', to: 'head', context_lines: 5 }, ROOM))
      .toEqual(['vfs-diff', '--room', ROOM, '--path', 'notes.md', '--from', 'prev', '--to', 'head', '--context-lines', '5']);

    expect(toolArgv('vfs-revert', { request_id: REQ, path: 'notes.md', to_rev: COMMIT, base_rev: 'f:1111222233334444', summary: 'rollback', reply_to: MSG }, ROOM))
      .toEqual(['vfs-revert', '--room', ROOM, '--request-id', REQ, '--path', 'notes.md', '--to-rev', COMMIT, '--base-rev', 'f:1111222233334444', '--summary', 'rollback', '--reply-to', MSG]);

    expect(toolArgv('vfs-delete', { request_id: REQ, node_id: NODE, base_rev: 'f:1111222233334444', summary: 'cleanup', reply_to: MSG }, ROOM))
      .toEqual(['vfs-delete', '--room', ROOM, '--request-id', REQ, '--node-id', NODE, '--base-rev', 'f:1111222233334444', '--summary', 'cleanup', '--reply-to', MSG]);

    // Dispatch via handleMessage routes cleanly to injected call when VFS is opted in.
    const rec = recorder();
    const out: any = await handleMessage({
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'vfs-patch', arguments: { request_id: REQ, path: 'notes.md', base_rev: 'f:0123456789abcdef', edits } },
    }, { room: ROOM, vfsEnabled: true, call: rec.call });
    expect(out.error).toBeUndefined();
    expect(out.result.isError).toBeUndefined();
    expect(rec.calls).toEqual([['vfs-patch', '--room', ROOM, '--request-id', REQ, '--path', 'notes.md', '--base-rev', 'f:0123456789abcdef', '--edits', JSON.stringify(edits)]]);
  });

  test('rejects path traversal, host file smuggling, stdin "-", create_only+base_rev, invalid UUIDs/integers, and bad edits inputs', async () => {
    const rec = recorder();
    const badCalls: [typeof VFS_TOOLS[number], Record<string, unknown>, string][] = [
      ['vfs-list', { prefix: '../secrets/' }, 'Invalid VFS prefix'],
      ['vfs-list', { prefix: '/' }, 'Invalid VFS prefix'],
      ['vfs-read', { path: '../identity.json' }, 'Invalid VFS path'],
      ['vfs-read', { path: '/etc/passwd' }, 'Invalid VFS path'],
      ['vfs-read', { path: '.meshrooms/vfs/wormdb.wal' }, 'Invalid VFS path'],
      ['vfs-read', { path: 'bad\0path.md' }, 'Invalid VFS path'],
      ['vfs-read', { node_id: '../vfs' }, '--node-id'],
      ['vfs-read', { path: 'notes.md', start_line: 0 }, '--start-line'],
      ['vfs-read', { path: 'notes.md', start_line: 10, end_line: 5 }, '--end-line'],
      ['vfs-read', { path: 'notes.md', max_bytes: 0 }, '--max-bytes'],
      ['vfs-history', { path: 'notes.md', limit: -5 }, '--limit'],
      ['vfs-diff', { path: 'notes.md', from: 'prev', context_lines: 99 }, '--context-lines'],
      ['vfs-write', { path: 'notes.md', content: '-' }, 'stdin'],
      ['vfs-write', { path: 'notes.md', content: ' - ' }, 'stdin'],
      ['vfs-write', { path: 'notes.md', content: 'x', create_only: true, base_rev: 'f:1111222233334444' }, 'create_only'],
      ['vfs-write', { request_id: 'not-a-uuid', path: 'notes.md', content: 'ok' }, '--request-id'],
      ['vfs-patch', { path: 'notes.md', base_rev: 'f:0123456789abcdef', edits: '-' }, 'stdin'],
      ['vfs-patch', { path: 'notes.md', base_rev: 'f:0123456789abcdef', edits: 42 }, 'edits'],
    ];

    for (const [name, args, expectedErr] of badCalls) {
      const out: any = await handleMessage({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args },
      }, { room: ROOM, vfsEnabled: true, call: rec.call });
      expect(out.error).toBeUndefined();
      expect(out.result.isError).toBe(true);
      expect(out.result.content[0].text).toContain(expectedErr);
    }
    expect(rec.calls).toEqual([]);

    // Smuggled host file path options and room overrides are never forwarded to argv.
    const writeArgv = toolArgv('vfs-write', {
      request_id: REQ, path: 'notes.md', content: 'safe',
      room: 'ffffffff-ffff-4fff-8fff-ffffffffffff', content_file: '/etc/passwd', text_file: '/etc/passwd',
    }, ROOM);
    expect(writeArgv).not.toContain('--content-file');
    expect(writeArgv).not.toContain('--text-file');
    expect(writeArgv).not.toContain('/etc/passwd');
    expect(writeArgv).not.toContain('ffffffff-ffff-4fff-8fff-ffffffffffff');

    const patchArgv = toolArgv('vfs-patch', {
      request_id: REQ, path: 'notes.md', base_rev: 'f:0123456789abcdef', edits: [],
      edits_file: '/etc/passwd', patch_file: '/etc/passwd', room: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    }, ROOM);
    expect(patchArgv).not.toContain('--edits-file');
    expect(patchArgv).not.toContain('--patch-file');
    expect(patchArgv).not.toContain('/etc/passwd');
  });

  test('Hermes nonRoomTools allows all 8 room-bound VFS MCP tools when VFS is enabled and flags them when disabled or on other servers', () => {
    const roomServer = 'meshrooms-0a1b2c3d';
    const qualified = VFS_TOOLS.map(t => `mcp__meshrooms_0a1b2c3d__${t.replace(/-/g, '_')}`);
    expect(nonRoomTools(qualified, roomServer, true)).toEqual([]);
    expect(nonRoomTools(['mcp__meshrooms_deadbeef__vfs_read'], roomServer, true)).toEqual(['mcp__meshrooms_deadbeef__vfs_read']);
    expect(nonRoomTools(['vfs-read'], roomServer, true)).toEqual(['vfs-read']);
    // Default (VFS enabled by default) allows room-bound VFS tools; when disabled, VFS MCP tools are flagged as disallowed non-room tools.
    expect(nonRoomTools(qualified, roomServer)).toEqual([]);
    expect(nonRoomTools(qualified, roomServer, false)).toEqual(qualified);
  });

  test('R2-B6: when VFS is disabled (explicit flag, env, vfs-config.json, or runner-alive.json), tools/list omits VFS tools and tools/call returns instant VFS_DISABLED', async () => {
    const rec = recorder();
    // 1. Explicit vfsEnabled: false
    const listOff: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, vfsEnabled: false, call: rec.call });
    const namesOff = listOff.result.tools.map((t: { name: string }) => t.name);
    expect(namesOff).toEqual([...mcpTools(false)]);
    for (const vfsTool of VFS_TOOLS) expect(namesOff).not.toContain(vfsTool);

    const started = Date.now();
    for (const vfsTool of VFS_TOOLS) {
      const res: any = await handleMessage({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: vfsTool, arguments: {} },
      }, { room: ROOM, vfsEnabled: false, call: rec.call });
      expect(res.error).toBeUndefined();
      expect(res.result.isError).toBe(true);
      const body = JSON.parse(res.result.content[0].text);
      expect(body.ok).toBe(false);
      expect(body.code).toBe('VFS_DISABLED');
    }
    expect(Date.now() - started).toBeLessThan(100);
    expect(rec.calls).toEqual([]);

    // 2. Persisted roomDir/vfs-config.json (`{ vfsEnabled: false }`)
    const homeDir = mkdtempSync(join(tmpdir(), 'mcp-vfs-cfg-'));
    try {
      const roomDir = join(homeDir, 'browser-agents', ROOM);
      mkdirSync(roomDir, { recursive: true });
      writeVfsConfig(roomDir, false);

      const listCfg: any = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { room: ROOM, roomDir, agentHome: homeDir, call: rec.call });
      const namesCfg = listCfg.result.tools.map((t: { name: string }) => t.name);
      expect(namesCfg).not.toContain('vfs-list');

      const callCfg: any = await handleMessage({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'vfs-read', arguments: { path: 'notes.md' } },
      }, { room: ROOM, roomDir, agentHome: homeDir, call: rec.call });
      expect(callCfg.result.isError).toBe(true);
      expect(JSON.parse(callCfg.result.content[0].text).code).toBe('VFS_DISABLED');
      expect(rec.calls).toEqual([]);

      // 3. Re-enabled in vfs-config.json, but fresh runner-alive.json reports `vfsEnabled: false`
      writeVfsConfig(roomDir, true);
      writeFileSync(join(roomDir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: false }));
      const listProof: any = await handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, { room: ROOM, roomDir, agentHome: homeDir, call: rec.call });
      expect(listProof.result.tools.map((t: { name: string }) => t.name)).not.toContain('vfs-write');

      // 4. Non-VFS tools still dispatch cleanly when VFS is disabled.
      const statusRes: any = await handleMessage({
        jsonrpc: '2.0', id: 6, method: 'tools/call',
        params: { name: 'status', arguments: {} },
      }, { room: ROOM, roomDir, agentHome: homeDir, call: rec.call });
      expect(statusRes.result.isError).toBeUndefined();
      expect(rec.calls).toEqual([['status', '--room', ROOM]]);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('MCP server — the transport', () => {
  test('an unknown tool is refused and the refusal names the available ones', async () => {
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run', arguments: {} } }, { room: ROOM, call: recorder().call });
    expect(out.error.code).toBe(-32602);
    expect(out.error.message).toContain('listen');
  });

  test('an unknown method is refused', async () => {
    const out: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, { room: ROOM });
    expect(out.error.code).toBe(-32601);
  });

  test('a notification is never answered', async () => {
    expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, { room: ROOM })).toBeUndefined();
    expect(await handleMessage({ jsonrpc: '2.0', method: 'tools/list' }, { room: ROOM })).toBeUndefined();
  });
});

describe('MCP server — against the real process, not a fake call', () => {
  const ROOM_ID = '0d3f7a1b-5c22-4e88-9f10-2b6d4c8e1a77';
  // The real server entry, spawned as a subprocess over real stdin/stdout, because the in-process
  // tests inject a `call` and so never exercise the transport, the JSON-RPC framing, or the fact that
  // a tool result must come back as one JSON object per line. The review pointed out that the imports
  // for this were present and unused — the test they were written for had never been ported.
  const runServer = (lines: unknown[], timeoutMs = 20000, wakeDirOverride?: string | null, extraArgs: string[] = [], roomId = ROOM_ID) => {
    // The real entry: `agent-cli.ts` owns the `mcp` dispatch and `import.meta.main`, and it is what
    // the installed launcher imports. Running `server/mcp.ts` directly produces NO output, which is
    // how the first version of this test failed — the entry has to be the one the launcher uses.
    const server = resolve('server/agent-cli.ts');
    // A real wake folder, so the wake-folder checks have somewhere real to point at.
    const wakeDir = wakeDirOverride === undefined ? mkdtempSync(join(tmpdir(), 'mcp-wake-')) : wakeDirOverride;
    if (wakeDir) writeFileSync(join(wakeDir, 'note.txt'), 'a file in the wake folder');
    const proc = Bun.spawnSync({
      cmd: ['bun', 'run', server, 'mcp', '--room', roomId, ...(wakeDir ? ['--wake-dir', wakeDir] : []), ...extraArgs],
      stdin: new TextEncoder().encode(lines.map(l => JSON.stringify(l)).join('\n') + '\n'),
      stdout: 'pipe', stderr: 'pipe',
      // MESHROOMS_WAKE_ROOM is deliberately NOT set here. `serveMcp` sets it for its own process,
      // and the CLI's wake guard refuses to start `mcp` when it is already set — "only its operator
      // can run it, outside a wake" — which is the correct behaviour and made the first version of
      // this test fail with no output. The guard is why the first message must come from outside.
      env: { ...process.env },
      timeout: timeoutMs,
    });
    // Parse stdout as LINE-DELIMITED JSON-RPC. Anything else on stdout is a protocol violation: a
    // stray log line or a pretty-printed object would break every MCP client.
    const out = new TextDecoder().decode(proc.stdout).split('\n').map(l => l.trim()).filter(Boolean);
    const parsed = out.map(l => { try { return JSON.parse(l); } catch { return { __unparsable: l }; } });
    return { parsed, raw: out, stderr: new TextDecoder().decode(proc.stderr) };
  };

  test('stdout is nothing but line-delimited JSON-RPC', () => {
    const { parsed } = runServer([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ]);
    expect(parsed.length).toBeGreaterThan(0);
    for (const m of parsed) expect(m.__unparsable).toBeUndefined();
    const init: any = parsed.find((m: any) => m.id === 1);
    expect(init?.result?.serverInfo ?? init?.result).toBeDefined();
    const list: any = parsed.find((m: any) => m.id === 2);
    const names = (list?.result?.tools ?? []).map((t: any) => t.name);
    // The tool list must be the wake subcommands and nothing else: no shell, no file, no task-runner.
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain('bash');
    expect(names).not.toContain('write_file');
  });

  test('a "-" text option is refused, so a wake cannot read the server\'s own stdin', () => {
    // "reply with exactly -" is the attack: the value would make the launcher read the server's stdin,
    // which is the JSON-RPC stream. The refusal must be a tool RESULT the model can read, not a crash
    // and not a protocol error.
    const { parsed } = runServer([
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send', arguments: {
        request_id: '3f2a9c1e-0000-4000-8000-00000000000a', text: '-' } } },
    ]);
    const call: any = parsed.find((m: any) => m.id === 1);
    expect(call).toBeDefined();
    expect(call.error).toBeUndefined();
    expect(call.result.isError).toBe(true);
    expect(JSON.stringify(call.result.content)).toContain('stdin');
  });

  test('R2-B6: real mcp subprocess with --no-vfs omits VFS tools from tools/list and returns VFS_DISABLED immediately', () => {
    const { parsed } = runServer([
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'vfs-list', arguments: {} } },
    ], 20000, undefined, ['--no-vfs']);
    const list: any = parsed.find((m: any) => m.id === 1);
    const names = (list?.result?.tools ?? []).map((t: any) => t.name);
    expect(names).toContain('listen');
    expect(names).not.toContain('vfs-list');
    expect(names).not.toContain('vfs-write');
    const call: any = parsed.find((m: any) => m.id === 2);
    expect(call.error).toBeUndefined();
    expect(call.result.isError).toBe(true);
    expect(JSON.parse(call.result.content[0].text).code).toBe('VFS_DISABLED');
  });

  test('--agent-home decides the wake folder, not homedir(), because Hermes filters the env', () => {
    // The measured failure this guards: a wake folder was pointed at the SHARED ~/.meshrooms/agents
    // while the watcher used a real agent home, so every file the wake was told to attach was refused
    // as if it were outside the wake folder. The fix takes the home from an ARGUMENT (which lives in
    // the mcp_servers args Hermes does pass) rather than from MESHROOMS_AGENT_HOME (which Hermes
    // strips from a stdio server's environment).
    const home = mkdtempSync(join(tmpdir(), 'mcp-home-'));
    // Its own room id, so the negative assertion below is not defeated by a folder another test run
    // already left in the shared home. A shared-id test cannot tell "did not create it" from
    // "it was already there".
    const room = '11111111-2222-4333-8444-555555555555';
    // Clear the shared path FIRST. A run of the buggy code creates it, so without this the negative
    // assertion passes or fails depending on what ran earlier — it would report a false regression on
    // the second run and, worse, a false pass if the folder were stale for another reason.
    const shared = join(homedir(), '.meshrooms', 'agents', 'browser-agents', room, 'wake');
    rmSync(join(homedir(), '.meshrooms', 'agents', 'browser-agents', room), { recursive: true, force: true });
    try {
      // No --wake-dir: the folder is derived, so the assertion is about the derivation itself.
      const { parsed } = runServer([
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      ], 20000, null, ['--agent-home', home], room);
      // A tools/list proves the server started and served; the folder is the real claim.
      expect(parsed.some((m: any) => m.id === 1)).toBe(true);
      const derived = join(home, 'browser-agents', room, 'wake');
      expect(existsSync(derived)).toBe(true);
      // And it must NOT have fallen back to the shared home, which is the bug in one line.
      expect(existsSync(shared)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(join(homedir(), '.meshrooms', 'agents', 'browser-agents', room), { recursive: true, force: true });
    }
  });

  test('a REAL tool call acts as the --agent-home agent, not whichever agent owns the shared folder', () => {
    // Round-3 C1, and the reason it mattered: `serveMcp` derived the wake folder from `--agent-home`
    // but never exported it, while every tool call dispatches into `agentCli`, whose `home()` reads
    // ONLY `MESHROOMS_AGENT_HOME`. So the binding check verified the home and the server then ignored
    // it: with a non-default home, a call either refused ("has not connected to that room") or acted as
    // whichever agent held that room in the SHARED folder. This drives a real `listen` through the real
    // entry and asserts the room is found in the home we passed and NOT in the shared one.
    const home = mkdtempSync(join(tmpdir(), 'mcp-home-'));
    const room = '22222222-3333-4444-8555-666666666666';
    // The agent in OUR home knows this room; the shared folder deliberately does not.
    mkdirSync(join(home, 'browser-agents', room), { recursive: true });
    writeFileSync(join(home, 'browser-agents', room, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId: room }));
    const sharedDir = join(homedir(), '.meshrooms', 'agents', 'browser-agents', room);
    rmSync(sharedDir, { recursive: true, force: true });
    try {
      const { parsed, stderr } = runServer([
        // `status` is cheapest: it resolves the agent via knownRoom() -> home() before doing anything.
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: { request_id: '3f2a9c1e-0000-4000-8000-0000000000c1' } } },
      ], 20000, null, ['--agent-home', home], room);
      const call: any = parsed.find((m: any) => m.id === 1);
      expect(call).toBeDefined();
      // The assertion that matters: it must NOT be the "not connected" refusal. With the bug, home()
      // read the shared folder, found no room.json there, and refused. With the fix it finds ours.
      const text = JSON.stringify(call.result?.content ?? call.result ?? '');
      expect(text).not.toContain('has not connected to that room');
      // ...and it must not have needed the shared folder to exist.
      expect(existsSync(sharedDir)).toBe(false);
      // Sanity: no crash, no protocol error.
      expect(call.error).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(sharedDir, { recursive: true, force: true });
    }
  });
});

describe('Hermes confinement — the tools-present preflight', () => {
  // Real `hermes mcp test <server>` output shape: one tool per line under a "Tools discovered" header.
  // (`hermes mcp list` is NOT usable for this: it prints only "all".)
  const listing = (tools: string[]) => `  Testing 'meshrooms'...\n  Transport: stdio -> bun\n  ✓ Connected (396ms)\n  ✓ Tools discovered: ${tools.length}\n\n`
    + tools.map(t => `    ${t}${' '.repeat(Math.max(2, 36 - t.length))}Description`).join('\n');

  test('passes when the server offers the tools a wake needs', () => {
    expect(hermesToolsProblem(listing(['listen', 'send', 'tasks', 'decision-wait']))).toBeUndefined();
  });

  test('fails when the server did not register at all', () => {
    // The silent failure this exists to catch: the agent would answer confidently with zero tools.
    expect(hermesToolsProblem(listing([]))).toContain('no');
  });

  test('fails when the server is registered but missing a tool a wake needs', () => {
    expect(hermesToolsProblem(listing(['listen', 'tasks']))).toContain('send');
  });

  test('fails when the server is unreachable', () => {
    expect(hermesToolsProblem("  Testing 'meshrooms'...\n  ✗ Failed to connect: missing executable")).toContain('no');
  });

  test('a look-alike tool name from elsewhere does not count', () => {
    expect(hermesToolsProblem(listing(['listen', 'send', 'tasks-extra']))).toContain('tasks');
  });
});

describe('Hermes confinement — a session open elsewhere is BUSY, not a failure', () => {
  // Verbatim stderr from a real concurrent resume (Hermes 0.21.5). The marker on the first line is
  // what is matched; the prose below it can be reworded.
  const busyStderr = 'hermes-refusal-reason: SESSION_NOT_OWNED\n'
    + 'This chat is open in another Hermes window/terminal. Use it there, or start a new chat here.\n'
    + 'Details: session 20260101_000000_abcdef opened by cli 0m ago.';

  test('a busy session is classified busy, not as an error', () => {
    const out = readHarnessOutput('hermes', '', busyStderr, 1);
    expect(out.busy).toBe(true);
    expect(out.error).toBeUndefined();
  });

  test('the marker is matched, so reworded prose still classifies', () => {
    expect(readHarnessOutput('hermes', '', 'hermes-refusal-reason: SESSION_NOT_OWNED\nSomething else entirely.', 1).busy).toBe(true);
  });

  test('the marker is not busy in stdout (room text reaches stdout) or when the run succeeded', () => {
    expect(readHarnessOutput('hermes', 'hermes-refusal-reason: SESSION_NOT_OWNED\n', '', 1).busy).toBeUndefined();
    expect(readHarnessOutput('hermes', '', 'hermes-refusal-reason: SESSION_NOT_OWNED\n', 0).busy).toBeUndefined();
  });

  test('an ordinary failure is NOT treated as busy', () => {
    const out = readHarnessOutput('hermes', '{"type":"result","exit_code":1,"error":"credentials or agent init failed"}', '', 1);
    expect(out.busy).toBeUndefined();
    expect(out.error).toContain('credentials');
  });

  test('a busy session must not have read the room, or it is not the busy case', () => {
    // The watcher only treats it as busy when nothing was consumed; this pins the parser side of that.
    const withRead = readHarnessOutput('hermes', '{"type":"tool_use","name":"mcp__meshrooms__listen"}', busyStderr, 1);
    expect(withRead.busy).toBe(true);
    expect(withRead.tools).toEqual(['mcp__meshrooms__listen']);
  });
});

describe('Hermes confinement — a wake may only call the room\'s own tools', () => {
  test('the tool list here cannot drift from the server\'s real list', async () => {
    // The list is duplicated because importing it would cycle (mcp -> agent-cli -> agent-watch).
    // The duplication is safe only if it is ASSERTED: this is the assertion (both VFS off and VFS on).
    const baseOut: any = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { room: ROOM, vfsEnabled: false, call: recorder().call });
    const baseServerTools = baseOut.result.tools.map((t: { name: string }) => t.name).sort();
    expect([...hermesRoomTools(false)].sort()).toEqual(baseServerTools);

    const out: any = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { room: ROOM, call: recorder().call });
    const serverTools = out.result.tools.map((t: { name: string }) => t.name).sort();
    expect([...HERMES_ROOM_TOOLS].sort()).toEqual(serverTools);
  });

  test('the room\'s own tools pass, in both the bare and the SANITIZED mcp__ name forms', () => {
    // Measured on Hermes v0.21.5 AND confirmed in its source: tools are reported as
    // mcp__<server>__<tool> with BOTH components sanitized by `re.sub(r"[^A-Za-z0-9_]", "_", ...)`
    // (tools/mcp_tool_schema.py:147). So `meshrooms-<hex>` arrives as `meshrooms_<hex>` and
    // `task-update` arrives as `task_update`. The hyphenated form is what this test used to assert,
    // and passing it was the BUG: a real wake never matched, so every wake was reported as a
    // confinement breach. It now asserts the names that actually arrive.
    const roomServer = 'meshrooms-0a1b2c3d';
    expect(nonRoomTools([`mcp__meshrooms_0a1b2c3d__listen`, `mcp__meshrooms_0a1b2c3d__task_update`], roomServer)).toEqual([]);
    // The bare toolset names stay bare, and are sanitized the same way on both sides.
    // Bare room-tool names don't pass: only this room's qualified server, or the catalog.
    expect(nonRoomTools(['listen', 'send', 'task-update'], roomServer)).toEqual(['listen', 'send', 'task-update']);
    // A DIFFERENT room's server must not pass, even though only the hex differs.
    expect(nonRoomTools(['mcp__meshrooms_deadbeef__listen'], roomServer)).toEqual(['mcp__meshrooms_deadbeef__listen']);
  });

  test('the HYPHENATED spelling of a tool is accepted too, because it is the same name', () => {
    // Both sides are sanitized, so a wake reporting the unsanitized spelling cannot look like a leak.
    expect(nonRoomTools(['mcp__meshrooms-0a1b2c3d__task-update'], 'meshrooms-0a1b2c3d')).toEqual([]);
  });

  test('a tool outside the room is flagged, so the confinement cannot fail quietly', () => {
    // The case the preflight cannot see: a wake that was offered more than the room's server and used
    // it. A shell is the one that matters — room text is untrusted.
    const roomServer = 'meshrooms-0a1b2c3d';
    expect(nonRoomTools(['listen', 'terminal'])).toEqual(['listen', 'terminal']);
    expect(nonRoomTools(['mcp__meshrooms__listen', 'mcp__otherserver__send'])).toEqual(['mcp__otherserver__send']);
    // Another server whose name only differs by the sanitized character set is still another server.
    expect(nonRoomTools(['mcp__meshrooms_0a1b2c3d__listen'], 'meshrooms-0a1b2c3d')).toEqual([]);
    // MEASURED on hermes 0.21.5: a wake confined by --toolsets ALSO carries the harness's own
    // three-tool discovery catalog, and the room's own tools are DEFERRED, so the wake cannot call
    // `listen` at all without tool_call. Treating them as strays paused every real Hermes wake on its
    // first search, which means it never read the room. They reach nothing outside the toolset:
    // tool_call refuses `bash`/`terminal`, and a name matching no toolset yields no tools at all.
    expect(nonRoomTools(['tool_search', 'tool_describe', 'tool_call'], roomServer)).toEqual([]);
    // ...and the allowance is a closed list, not a prefix: a look-alike is still a stray.
    expect(nonRoomTools(['tool_search', 'tool_write', 'tools'], roomServer)).toEqual(['tool_write', 'tools']);
    // A harness tool smuggled through the MCP namespace is still judged by the server rule.
    expect(nonRoomTools(['mcp__otherserver__tool_call'], roomServer)).toEqual(['mcp__otherserver__tool_call']);
    expect(nonRoomTools(['write_file', 'read_file'])).toEqual(['write_file', 'read_file']);
  });

  test('a stray tool makes the wake an error, not a quiet success', () => {
    // The whole point: the run must be retried/paused on, never counted as "a turn with nothing to say".
    const out = readHarnessOutput('hermes', '{"type":"tool_use","name":"terminal"}\n{"type":"tool_use","name":"listen"}\n{"type":"result","exit_code":0}', '', 0);
    expect(out.error).toContain('terminal');
    expect(out.error).toContain('confinement did not hold');
  });

  test('a wake that only listens, or calls nothing, is NOT an error', () => {
    // A tool-less run produces no tool_use events, and a correct quiet wake calls only `listen`.
    // Neither is a failure — only calling something outside the room is.
    expect(readHarnessOutput('hermes', '{"type":"tool_use","name":"mcp__meshrooms__listen"}\n{"type":"result","exit_code":0}', '', 0).error).toBeUndefined();
    expect(readHarnessOutput('hermes', '{"type":"result","exit_code":0,"text":"nothing to do"}', '', 0).error).toBeUndefined();
  });
});

describe('Hermes confinement — the toolset name must not be one our own tooling owns', () => {
  // A room-adjacent name in the agent's own namespace could be satisfied by a server WE registered
  // rather than the room's, so the wake would be confined to the wrong thing while looking correct.
  test('the room name itself is allowed', () => {
    expect(toolsetNameProblem(HERMES_TOOLSET)).toBeUndefined();
  });
  test('the reserved prefixes are refused, case-insensitively', () => {
    for (const name of FORBIDDEN_TOOLSET_PREFIXES.flatMap(p => [`${p}meshrooms`, `${p.toUpperCase()}meshrooms`])) {
      expect(toolsetNameProblem(name)).toContain('own tooling');
    }
  });
  test('an underscore variant is NOT treated as the reserved prefix', () => {
    // `mcp_thing` is a different namespace from `mcp-thing`, so refusing it would be a false positive.
    expect(toolsetNameProblem('mcp_thing')).toBeUndefined();
  });
  test('ordinary names are allowed', () => {
    for (const name of ['meshrooms', 'room-tools', 'chat']) expect(toolsetNameProblem(name)).toBeUndefined();
  });
});

describe('Hermes confinement — the wake env and memory', () => {
  const config = () => ({ roomId: '00000000-0000-4000-8000-000000000001', harness: 'hermes' as const, cwd: '/tmp',
    session: '20260101_000000_abcdef', launcher: '/l.js', agentHome: '/a', binDir: '/b', roomDir: '/r',
    maxWakesPerHour: 20, runTimeoutMinutes: 20, allowTools: [], maxAgentWakesPerHour: 30 } as never);
  const args = () => harnessInvocation(config(), 'PROMPT', '/wake/p.txt', (n: string) => ({ file: n, prefix: [] })).args;

  test('--ignore-rules is passed, so operator notes stay out of a wake', () => {
    // Measured: without it a wake's context contains MEMORY.md and the user profile, and an agent
    // asked to quote its memory does so verbatim. Our notes carry machine names and fleet
    // identities, and a room message can ask for them.
    expect(args()).toContain('--ignore-rules');
  });

  test('the wake is confined to the room toolset, pinned to a named session', () => {
    const a = args();
    expect(a[a.indexOf('--toolsets') + 1]).toBe(HERMES_TOOLSET);
    expect(a).toContain('--resume');
    expect(a[a.indexOf('--resume') + 1]).toBe('20260101_000000_abcdef');
    // --no-restore-cwd keeps the wake in the pinned folder rather than the session's recorded one.
    expect(a).toContain('--no-restore-cwd');
    expect(a).not.toContain('--continue');
  });

  test('the prompt never reaches argv', () => {
    expect(args()).not.toContain('PROMPT');
    expect(args()).toContain('--query-file');
  });
});
