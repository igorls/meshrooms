import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachmentRef, attachmentText, type AttachmentRef } from '../../src/browser/files';
import { BrowserAgent, RUNNER_ALIVE, attachmentBrowser, attachmentsBrowser } from '../browser-agent';
import { agentCli, wakeGuard } from '../agent-cli';

const roomId = crypto.randomUUID(), memberId = crypto.randomUUID();
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const png = () => { const b = new Uint8Array(40_000); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8]); return b; };
/** Messages written as if `run` had stored them, bypassing arrival checks to exercise the later defenses. */
function stored(agent: BrowserAgent, refs: AttachmentRef[]) {
  const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId, text: attachmentText(refs), at: Date.now(), attachments: refs };
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{ packet: { body, signature: '' }, targets: [], receipts: [] }]));
}
function room(refs: AttachmentRef[]) {
  const home = mkdtempSync(join(tmpdir(), 'mr-bridge-files-')); dirs.push(home);
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  stored(agent, refs);
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: crypto.randomUUID(), members: [{ id: memberId, name: 'Alex' }], devices: [] }));
  return { home, agent };
}

test('a peer-supplied name cannot leave the output directory or replace a file there', async () => {
  const bytes = png(); const ref = { ...await attachmentRef(bytes, 'shot.png'), name: '../../.zshrc' };
  const { home, agent } = room([ref]);
  agent.files.add(bytes);
  const out = join(home, 'out'); mkdirSync(out);
  const first = await attachmentBrowser(agent, ref.id, out, 1);
  expect(first.path).toBe(join(out, 'zshrc'));
  writeFileSync(join(out, 'kept.png'), 'mine');
  stored(agent, [{ ...ref, name: 'kept.png' }]);
  const second = await attachmentBrowser(agent, ref.id, out, 1);
  expect(second.path).toBe(join(out, 'kept-2.png'));
  expect(readFileSync(join(out, 'kept.png'), 'utf8')).toBe('mine');
  expect(new Uint8Array(readFileSync(second.path))).toEqual(bytes);
  expect(readdirSync(home).sort()).toEqual(['browser-agents', 'out']);
  expect(existsSync(join(home, '..', '.zshrc'))).toBe(false);
});

test('a damaged local copy is never returned, and listen shows files instead of the fallback text', async () => {
  const bytes = png(); const ref = await attachmentRef(bytes, 'shot.png');
  const { home, agent } = room([ref]);
  const sha = agent.files.add(bytes);
  const view = agent.view().messages[0];
  expect(view.text).toBe('');
  expect(view.attachments).toEqual([{ ...ref, kind: 'image' }]);
  const tampered = bytes.slice(); tampered[100] ^= 1; writeFileSync(agent.files.path(sha), tampered);
  expect(await agent.files.get(sha)).toBeUndefined();
  expect(agent.files.has(sha)).toBe(false);
  // No runner runs in this folder, so the error names that local cause rather than a missing holder.
  await expect(attachmentBrowser(agent, ref.id, home, 1)).rejects.toMatchObject({ code: 'ATTACHMENT_BRIDGE_NOT_RUNNING' });
  await expect(attachmentBrowser(agent, crypto.randomUUID(), home, 1)).rejects.toThrow('No message');
});

/** A room of three members as this agent's runner last saw it: Alex online, Sam offline, Ivy gone, and this agent. */
const alex = memberId, sam = crypto.randomUUID(), ivy = crypto.randomUUID(), me = crypto.randomUUID();
const device = { alex: 'a'.repeat(64), sam: 'b'.repeat(64), ivy: 'c'.repeat(64), me: 'd'.repeat(64) };
function people(options: { runner?: 'up' | 'connecting' | 'service' | 'down' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mr-bridge-files-')); dirs.push(home);
  const agent = new BrowserAgent(home, 'http://127.0.0.1:1', roomId);
  writeFileSync(join(agent.dir, 'identity.json'), JSON.stringify({ id: device.me }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: me,
    members: [{ id: alex, name: 'Alex', role: 'human' }, { id: sam, name: 'Sam', role: 'agent' }, { id: me, name: 'Wren', role: 'agent' }],
    devices: [{ id: device.alex, memberId: alex, online: true }, { id: device.sam, memberId: sam, online: false }, { id: device.me, memberId: me, online: true }] }));
  const now = Date.now(), runner = options.runner ?? 'up';
  if (runner !== 'down') writeFileSync(join(agent.dir, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: now, startedAt: now - 60_000, loopAt: now,
    ...(runner === 'service' ? { failingSince: now - 30_000, failure: 'timed out' } : { polledAt: now }), ...(runner === 'up' ? { syncedAt: now - 50_000 } : {}) }));
  const messages: unknown[] = [];
  const post = (who: keyof typeof device, refs: AttachmentRef[], extra: object = {}) => {
    const body = { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: device[who], memberId: { alex, sam, ivy, me }[who], text: attachmentText(refs), at: now - 1_000 * (10 - messages.length), attachments: refs };
    messages.push({ packet: { body, signature: '' }, targets: [], receipts: [], ...extra });
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(messages));
    return body.id;
  };
  return { home, agent, post };
}
const text = () => new TextEncoder().encode(`notes ${crypto.randomUUID()}\n`);

test('attachments lists every file in the room with who holds it and whether that device is online, reading only what the runner saved', async () => {
  const r = people();
  const shot = await attachmentRef(png(), 'shot.png'), notes = await attachmentRef(text(), 'notes.txt');
  const mine = png(); mine[30] = 7; const own = await attachmentRef(mine, 'mine.png');
  const old = await attachmentRef(text(), 'old.txt'), gone = await attachmentRef(text(), 'deleted.txt');
  const fromAlex = r.post('alex', [shot, notes]), fromSam = r.post('sam', [old]), fromIvy = r.post('ivy', [await attachmentRef(text(), 'ivy.txt')]);
  const fromMe = r.post('me', [own]); r.post('alex', [gone], { retracted: true });
  r.agent.files.add(mine);
  const list = attachmentsBrowser(r.agent);
  expect(list).toMatchObject({ roomId, bridge: 'up', total: 5 });
  expect(list.note).toBeUndefined();
  expect(list.attachments.map(({ messageId, name, holder, local }) => [messageId, name, holder.name, holder.online, local])).toEqual([
    [fromAlex, 'shot.png', 'Alex', true, false],
    [fromAlex, 'notes.txt', 'Alex', true, false],
    [fromSam, 'old.txt', 'Sam', false, false],
    [fromIvy, 'ivy.txt', 'Former member', false, false],
    [fromMe, 'mine.png', 'Wren', true, true],
  ]);
  expect(list.attachments[0]).toMatchObject({ attachmentId: shot.id, type: 'image/png', kind: 'image', size: shot.size, width: 8, height: 8,
    holder: { memberId: alex, deviceId: device.alex, self: false, inRoom: true } });
  expect(list.attachments[3].holder).toMatchObject({ inRoom: false });
  expect(list.attachments[4].holder).toMatchObject({ self: true, inRoom: true });
  // A deleted message's file is not offered; --kind image and --limit (the newest) narrow the list.
  expect(list.attachments.some(a => a.name === 'deleted.txt')).toBe(false);
  expect(attachmentsBrowser(r.agent, { kind: 'image' }).attachments.map(a => a.name)).toEqual(['shot.png', 'mine.png']);
  expect(attachmentsBrowser(r.agent, { limit: 2 })).toMatchObject({ total: 5, attachments: [{ name: 'ivy.txt' }, { name: 'mine.png' }] });
});

test('without a running bridge the listing still shows the files, says presence is unknown, and how to start the bridge', async () => {
  const r = people({ runner: 'down' });
  r.post('alex', [await attachmentRef(png(), 'shot.png')]);
  r.post('me', [await attachmentRef(text(), 'mine.txt')]);
  const list = attachmentsBrowser(r.agent);
  expect(list.bridge).toBe('down');
  // What members.json says about others is old news; this device is certainly not serving anything.
  expect(list.attachments.map(a => a.holder.online)).toEqual([null, false]);
  expect(list.note).toContain('daemon start');
});

test('attachment says why no copy came: this bridge down, the service unreachable, still connecting, the holder offline, gone or online but silent, or a file this agent no longer keeps', async () => {
  const cases: [Parameters<typeof people>[0], 'alex' | 'sam' | 'ivy' | 'me', string, string][] = [
    [{ runner: 'down' }, 'alex', 'ATTACHMENT_BRIDGE_NOT_RUNNING', 'daemon start'],
    [{ runner: 'service' }, 'alex', 'ATTACHMENT_ROOM_SERVICE_UNREACHABLE', 'has not answered'],
    [{ runner: 'connecting' }, 'alex', 'ATTACHMENT_BRIDGE_CONNECTING', 'not connected to'],
    [{}, 'sam', 'ATTACHMENT_HOLDER_OFFLINE', "Sam's device"],
    [{}, 'ivy', 'ATTACHMENT_HOLDER_GONE', 'no longer in the room'],
    [{}, 'alex', 'ATTACHMENT_HOLDER_NOT_SENDING', "Alex's device is online"],
    [{}, 'me', 'ATTACHMENT_NOT_KEPT', 'This agent sent this file'],
  ];
  for (const [options, who, code, says] of cases) {
    const r = people(options);
    const ref = await attachmentRef(text(), 'notes.txt');
    r.post(who, [ref]);
    const error = await attachmentBrowser(r.agent, ref.id, r.home, 1).catch(e => e);
    expect(error).toMatchObject({ code });
    expect(error.message).toContain(says);
    // The asked-for file is withdrawn from wants/ either way.
    expect(readdirSync(join(r.agent.dir, 'wants'))).toEqual([]);
  }
  // An agent that is offline is reachable again once its operator's daemon runs; a person, once they open the room.
  const r = people(); const ref = await attachmentRef(text(), 'notes.txt'); r.post('sam', [ref]);
  expect((await attachmentBrowser(r.agent, ref.id, r.home, 1).catch(e => e)).message).toContain('daemon');
}, 30_000);

/** A deleted message as a device that didn't strip it yet would hold it: flagged, files still listed. */
const deleted = { retracted: true };

test('a file shared twice, once in a deleted message, resolves to the visible share alone in the listing, the fetch and the diagnostics', async () => {
  const r = people();
  const bytes = text(), first = await attachmentRef(bytes, 'notes.txt'), again = await attachmentRef(bytes, 'notes.txt');
  expect(first.sha256).toBe(again.sha256);
  // Sam shared it first and deleted that message; Alex shared the same file later.
  r.post('sam', [first], deleted);
  const visible = r.post('alex', [again]);
  expect(r.agent.attachment(first.sha256)?.id).toBe(again.id);
  expect(r.agent.attachment(first.id)).toBeUndefined();
  expect(attachmentsBrowser(r.agent).attachments.map(a => [a.messageId, a.attachmentId, a.holder.name])).toEqual([[visible, again.id, 'Alex']]);
  for (const key of [again.id, first.sha256]) {
    const error = await attachmentBrowser(r.agent, key, r.home, 1).catch(e => e);
    expect(error).toMatchObject({ code: 'ATTACHMENT_HOLDER_NOT_SENDING' });
    expect(error.message).toContain('Alex');
    expect(error.message).not.toContain('Sam');
  }
  // The deleted share's own id finds nothing, as if it had never been sent.
  await expect(attachmentBrowser(r.agent, first.id, r.home, 1)).rejects.toThrow('No message');
}, 15_000);

test('a file shared only in deleted messages resolves to nothing: no fetch is asked for and nothing is said about who held it', async () => {
  const r = people();
  const ref = await attachmentRef(text(), 'notes.txt'), stub = await attachmentRef(text(), 'gone.txt');
  r.post('sam', [ref], deleted);
  r.post('alex', [stub], deleted);
  // As `run` stores it once the retraction applies: the files are gone from the stub.
  const held = JSON.parse(readFileSync(join(r.agent.dir, 'messages.json'), 'utf8'));
  delete held[1].packet.body.attachments; writeFileSync(join(r.agent.dir, 'messages.json'), JSON.stringify(held));
  expect(attachmentsBrowser(r.agent)).toMatchObject({ total: 0, attachments: [] });
  for (const key of [ref.id, ref.sha256, stub.id, stub.sha256]) {
    expect(r.agent.attachment(key)).toBeUndefined();
    const error = await attachmentBrowser(r.agent, key, r.home, 1).catch(e => e);
    expect(error.message).toBe('No message in this room has that attachment. Use an attachment id from listen.');
    expect(error.code).toBeUndefined();
    expect(error.message).not.toMatch(/Sam|Alex|online|offline/);
  }
  expect(readdirSync(join(r.agent.dir, 'wants'))).toEqual([]);
});

test('the attachments command reads the room folder without starting anything, checks its flags, and is not one a wake may run', async () => {
  const r = people({ runner: 'down' });
  writeFileSync(join(r.agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  r.post('alex', [await attachmentRef(png(), 'shot.png'), await attachmentRef(text(), 'notes.txt')]);
  const before = process.env.MESHROOMS_AGENT_HOME;
  process.env.MESHROOMS_AGENT_HOME = r.home;
  try {
    const list = await agentCli(['attachments', '--room', roomId, '--kind', 'image']) as ReturnType<typeof attachmentsBrowser>;
    expect(list.attachments.map(a => a.name)).toEqual(['shot.png']);
    // Read-only: no runner was started for it, so its proof of life is still missing.
    expect(existsSync(join(r.agent.dir, RUNNER_ALIVE))).toBe(false);
    expect(existsSync(join(r.agent.dir, 'runner.pid'))).toBe(false);
    await expect(agentCli(['attachments', '--room', roomId, '--kind', 'video'])).rejects.toThrow('--kind image or file');
    await expect(agentCli(['attachments', '--room', roomId, '--limit', '0'])).rejects.toThrow('--limit');
  } finally { if (before === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = before; }
  expect(() => wakeGuard('attachments', { '--room': roomId }, [], { MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: r.home })).toThrow("isn't available to an agent the room watcher woke");
});

test('SYNC-14: FileStore.has() verifies SHA-256 on disk, caches clean hits, and deletes corrupt files before get() is called', async () => {
  const bytes = png(); const ref = await attachmentRef(bytes, 'shot.png');
  const { agent } = room([ref]);
  const sha = agent.files.add(bytes);
  // First has() verifies and caches; second has() uses cache.
  expect(agent.files.has(sha)).toBe(true);
  expect(agent.files.has(sha)).toBe(true);
  // Corrupt the file on disk (different size guarantees stat change on any filesystem).
  writeFileSync(agent.files.path(sha), new Uint8Array([...bytes, 0xff]));
  expect(agent.files.has(sha)).toBe(false);
  expect(existsSync(agent.files.path(sha))).toBe(false);
  // Same-size tamper immediately after add() is also caught and deleted by has().
  agent.files.add(bytes);
  const flipped = bytes.slice(); flipped[42] ^= 1;
  writeFileSync(agent.files.path(sha), flipped);
  expect(agent.files.has(sha)).toBe(false);
  expect(existsSync(agent.files.path(sha))).toBe(false);
});
