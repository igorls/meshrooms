import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachmentRef, attachmentText, type AttachmentRef } from '../../src/browser/files';
import { ATTACHMENT_POLL_MS, BrowserAgent, RUNNER_ALIVE, attachmentBrowser, attachmentsBrowser } from '../browser-agent';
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
  expect(ATTACHMENT_POLL_MS).toBe(300);
  await expect(attachmentBrowser(agent, ref.id, home, 0.05, undefined, undefined, 10)).rejects.toMatchObject({ code: 'ATTACHMENT_BRIDGE_NOT_RUNNING' });
  await expect(attachmentBrowser(agent, crypto.randomUUID(), home, 0.05, undefined, undefined, 10)).rejects.toThrow('No message');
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
    const error = await attachmentBrowser(r.agent, ref.id, r.home, 0.05, undefined, undefined, 10).catch(e => e);
    expect(error).toMatchObject({ code });
    expect(error.message).toContain(says);
    // The asked-for file is withdrawn from wants/ either way.
    expect(readdirSync(join(r.agent.dir, 'wants'))).toEqual([]);
  }
  // An agent that is offline is reachable again once its operator's daemon runs; a person, once they open the room.
  const r = people(); const ref = await attachmentRef(text(), 'notes.txt'); r.post('sam', [ref]);
  expect((await attachmentBrowser(r.agent, ref.id, r.home, 0.05, undefined, undefined, 10).catch(e => e)).message).toContain('daemon');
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
    const error = await attachmentBrowser(r.agent, key, r.home, 0.05, undefined, undefined, 10).catch(e => e);
    expect(error).toMatchObject({ code: 'ATTACHMENT_HOLDER_NOT_SENDING' });
    expect(error.message).toContain('Alex');
    expect(error.message).not.toContain('Sam');
  }
  // The deleted share's own id finds nothing, as if it had never been sent.
  await expect(attachmentBrowser(r.agent, first.id, r.home, 0.05, undefined, undefined, 10)).rejects.toThrow('No message');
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

test('an attachment id belongs to its message: reused by another member for another file, it is refused until --message says which is meant', async () => {
  const r = people();
  const good = text(), planted = text();
  const mine = await attachmentRef(good, 'notes.txt'), reused = { ...await attachmentRef(planted, 'notes.txt'), id: mine.id };
  // Sam's message is stored first, as a backdated one served in history would be; Alex's is the one the id came from.
  const fromSam = r.post('sam', [reused]), fromAlex = r.post('alex', [mine]);
  r.agent.files.add(good); r.agent.files.add(planted);
  const out = join(r.home, 'out'); mkdirSync(out);
  const error = await attachmentBrowser(r.agent, mine.id, out, 1).catch(e => e);
  expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
  expect(error.message).toBe(`Attachment id ${mine.id} names different files (or the same file under another name or type) in 2 messages (${fromSam}, ${fromAlex}). Say which message you mean with --message <message id>.`);
  expect(() => r.agent.attachment(mine.id)).toThrow('names different files');
  expect(readdirSync(out)).toEqual([]);
  // Inside a message the id names one file, whichever message is stored first.
  const saved = await attachmentBrowser(r.agent, mine.id, out, 1, fromAlex);
  expect(new Uint8Array(readFileSync(saved.path))).toEqual(good);
  expect(saved.sha256).toBe(mine.sha256);
  expect((await attachmentBrowser(r.agent, mine.id, out, 1, fromSam)).sha256).toBe(reused.sha256);
  // A hash names its bytes wherever they are, with or without a message.
  expect((await attachmentBrowser(r.agent, mine.sha256, out, 1)).sha256).toBe(mine.sha256);
  expect((await attachmentBrowser(r.agent, reused.sha256, out, 1, fromSam)).sha256).toBe(reused.sha256);
  // A message that doesn't carry it, or isn't here, resolves to nothing.
  const other = r.post('alex', [await attachmentRef(text(), 'other.txt')]);
  for (const [key, message] of [[mine.id, other], [mine.id, crypto.randomUUID()], [mine.sha256, fromSam]])
    await expect(attachmentBrowser(r.agent, key!, out, 1, message)).rejects.toThrow('That message has no such attachment, or it is not in this room any more.');
});

test('an attachment id that names one file works without --message: alone in the room, or shared again under the same id', async () => {
  const r = people();
  const bytes = text(), ref = await attachmentRef(bytes, 'notes.txt');
  const first = r.post('alex', [ref]);
  r.agent.files.add(bytes);
  const out = join(r.home, 'out'); mkdirSync(out);
  expect((await attachmentBrowser(r.agent, ref.id, out, 1)).sha256).toBe(ref.sha256);
  // The same reference in a second message (the same id for the same bytes, name and type) is no conflict: the first share answers.
  r.post('sam', [{ ...ref }]);
  expect(r.agent.attachmentReference(ref.id)?.body.id).toBe(first);
  expect((await attachmentBrowser(r.agent, ref.id, out, 1)).name).toBe('notes.txt');
  // A deleted message's reuse of the id is not counted: it carries no files any more.
  r.post('sam', [{ ...await attachmentRef(text(), 'gone.txt'), id: ref.id }], deleted);
  expect(r.agent.attachment(ref.id)?.sha256).toBe(ref.sha256);
});

test('an attachment id reused for the same bytes under another name or type is refused without --message: a reuse cannot rename or retype another member\'s file', async () => {
  for (const change of [{ name: 'invoice.exe' }, { type: 'application/x-msdownload' }, { name: 'notes.html', type: 'text/html' }]) {
    const r = people();
    const bytes = text(), ref = await attachmentRef(bytes, 'notes.txt');
    // Sam's reuse is stored first, as a backdated one served in history would be: the same id and the same hash.
    const fromSam = r.post('sam', [{ ...ref, ...change }]), fromAlex = r.post('alex', [ref]);
    r.agent.files.add(bytes);
    const out = join(r.home, 'out'); mkdirSync(out);
    const error = await attachmentBrowser(r.agent, ref.id, out, 1).catch(e => e);
    expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
    expect(error.message).toBe(`Attachment id ${ref.id} names different files (or the same file under another name or type) in 2 messages (${fromSam}, ${fromAlex}). Say which message you mean with --message <message id>.`);
    expect(() => r.agent.attachmentReference(ref.id)).toThrow('names different files');
    expect(readdirSync(out)).toEqual([]);
    // Each message answers with its own entry; the hash still names its bytes.
    const saved = await attachmentBrowser(r.agent, ref.id, out, 1, fromAlex);
    expect([saved.name, saved.type]).toEqual([ref.name, ref.type]);
    expect((await attachmentBrowser(r.agent, ref.sha256, out, 1)).sha256).toBe(ref.sha256);
  }
});

/** Two stored copies of one message id: Alex's message, and Sam's signed under the same id with the same attachment id. `first` says whose arrived first. */
async function copies(first: 'alex' | 'sam', names: { alex?: string; sam?: string; sameFile?: boolean } = {}) {
  const r = people();
  const good = text(), planted = names.sameFile ? good : text();
  const mine = await attachmentRef(good, names.alex ?? 'notes.txt'), reused = { ...await attachmentRef(planted, names.sam ?? 'notes.txt'), id: mine.id };
  r.post('sam', [reused]); const id = r.post('alex', [mine]);
  const file = join(r.agent.dir, 'messages.json'), held = JSON.parse(readFileSync(file, 'utf8'));
  held[0].packet.body.id = id; held[0].receivedAt = first === 'sam' ? 500 : 2_000; held[1].receivedAt = 1_000;
  const write = () => writeFileSync(file, JSON.stringify(held));
  write();
  r.agent.files.add(good); r.agent.files.add(planted);
  const out = join(r.home, 'out'); mkdirSync(out);
  return { ...r, id, mine, reused, good, planted, held, write, out, alexs: `${device.alex}:${id}`, sams: `${device.sam}:${id}` };
}

test('a message id two messages have does not say which is meant: whichever arrived first, the id alone is refused, and <deviceId>:<id> names one copy', async () => {
  for (const first of ['sam', 'alex'] as const) {
    const r = await copies(first);
    // listen marks the later arrival, and gives each of the two the form that names it alone.
    expect(r.agent.view().messages.map(m => [m.author, 'collidingCopy' in m, m.messageKey])).toEqual([['Sam', first === 'alex', r.sams], ['Alex', first === 'sam', r.alexs]]);
    expect(attachmentsBrowser(r.agent).attachments.map(a => [a.messageId, a.messageKey, a.holder.name])).toEqual([[r.id, r.sams, 'Sam'], [r.id, r.alexs, 'Alex']]);
    const error = await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.id).catch(e => e);
    expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
    expect(error.message).toBe(`2 messages in this room have the id ${r.id}, and they do not all show attachment ${r.mine.id} alike (the same file, name and type), so the id alone does not say which is meant. `
      + `Say which with --message <device id>:<message id>, the messageKey listen shows on each: ${r.sams}, ${r.alexs}.`);
    expect(readdirSync(r.out)).toEqual([]);
    // The device form resolves inside exactly that copy, by attachment id or by hash.
    expect(new Uint8Array(readFileSync((await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.alexs)).path))).toEqual(r.good);
    expect(new Uint8Array(readFileSync((await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.sams)).path))).toEqual(r.planted);
    expect(r.agent.attachmentReference(r.mine.sha256, r.alexs)?.body.deviceId).toBe(device.alex);
    expect(r.agent.attachmentReference(r.mine.sha256, r.sams)).toBeUndefined();
    expect(r.agent.attachmentReference(r.mine.id, `${device.ivy}:${r.id}`)).toBeUndefined();
    // Without a message at all, the two are listed in that form too.
    const bare = await attachmentBrowser(r.agent, r.mine.id, r.out, 1).catch(e => e);
    expect(bare.message).toBe(`Attachment id ${r.mine.id} names different files (or the same file under another name or type) in 2 messages (${r.sams}, ${r.alexs}). Say which message you mean with --message, written as it is listed here.`);
    // A message whose id is its own alone carries no such form.
    const alone = r.post('alex', [await attachmentRef(text(), 'other.txt')]);
    expect(r.agent.view().messages.find(m => m.id === alone)).not.toHaveProperty('messageKey');
    expect(attachmentsBrowser(r.agent).attachments.find(a => a.messageId === alone)).not.toHaveProperty('messageKey');
  }
});

test('a deleted message\'s id never falls through to the copy that is left: the id alone is refused, whichever copy was deleted, and the deleted copy is listed as that', async () => {
  for (const [first, gone] of [['alex', 'alex'], ['sam', 'alex'], ['alex', 'sam']] as const) {
    const r = await copies(first);
    r.held[gone === 'sam' ? 0 : 1].retracted = true; r.write();
    const left = gone === 'alex' ? r.sams : r.alexs, deleted = gone === 'alex' ? r.alexs : r.sams;
    const error = await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.id).catch(e => e);
    expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
    // Both are listed, in the order they are stored: the copy that is left is not offered as the only one there is.
    expect(error.message).toEndWith(`the messageKey listen shows on each: ${r.sams}${gone === 'sam' ? ' (deleted)' : ''}, ${r.alexs}${gone === 'alex' ? ' (deleted)' : ''}.`);
    expect(readdirSync(r.out)).toEqual([]);
    // The deleted copy carries nothing; the other is still there for whoever names it.
    await expect(attachmentBrowser(r.agent, r.mine.id, r.out, 1, deleted)).rejects.toThrow('That message has no such attachment, or it is not in this room any more.');
    expect((await attachmentBrowser(r.agent, r.mine.id, r.out, 1, left)).sha256).toBe(gone === 'alex' ? r.reused.sha256 : r.mine.sha256);
  }
  // Both deleted: nothing is left to mean.
  const r = await copies('alex');
  r.held[0].retracted = r.held[1].retracted = true; r.write();
  await expect(attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.id)).rejects.toThrow('That message has no such attachment, or it is not in this room any more.');
  // A copy that carries no such attachment is no better than a deleted one.
  const q = await copies('alex');
  delete q.held[0].packet.body.attachments; q.write();
  expect(() => q.agent.attachmentReference(q.mine.id, q.id)).toThrow(`the messageKey listen shows on each: ${q.sams} (without this attachment), ${q.alexs}.`);
  expect(q.agent.attachmentReference(q.mine.id, q.sams)).toBeUndefined();
  expect(q.agent.attachmentReference(q.mine.id, q.alexs)?.ref.sha256).toBe(q.mine.sha256);
});

test('with --message, the name, type and sender are that message\'s own entry: copies of an id that show the same bytes under another name or type do not answer for each other', async () => {
  for (const first of ['sam', 'alex'] as const) {
    // The same bytes, renamed: whichever arrived first, the id alone is refused, and each device form answers with its own entry.
    const r = await copies(first, { sameFile: true, alex: 'report.txt', sam: 'renamed.md' });
    expect(r.reused.sha256).toBe(r.mine.sha256);
    const error = await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.id).catch(e => e);
    expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
    expect(error.message).toEndWith(`the messageKey listen shows on each: ${r.sams}, ${r.alexs}.`);
    expect(readdirSync(r.out)).toEqual([]);
    expect(await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.alexs)).toMatchObject({ name: 'report.txt', type: r.mine.type });
    expect(await attachmentBrowser(r.agent, r.mine.sha256, r.out, 1, r.sams)).toMatchObject({ name: 'renamed.md', type: r.reused.type });
    expect(readdirSync(r.out).sort()).toEqual(['renamed.md', 'report.txt']);
    // The same name with another type, or another size or picture size said of it, is no better.
    for (const change of [{ type: 'application/pdf' }, { size: r.mine.size + 1 }, { width: 8, height: 8 }]) {
      r.held[0].packet.body.attachments = [{ ...r.mine, ...change }]; r.write();
      expect(() => r.agent.attachmentReference(r.mine.id, r.id)).toThrow('they do not all show attachment');
      expect(r.agent.attachmentReference(r.mine.id, r.alexs)?.ref).toEqual(r.mine);
    }
    // Alike in everything, the two copies are no question: the id alone answers, with the copy listen shows under it.
    r.held[0].packet.body.attachments = [r.mine]; r.write();
    expect(r.agent.attachmentReference(r.mine.id, r.id)).toMatchObject({ ref: r.mine, body: { deviceId: first === 'sam' ? device.sam : device.alex } });
    expect((await attachmentBrowser(r.agent, r.mine.id, r.out, 1, r.id)).name).toBe('report.txt');
  }
  // The same file in two messages of their own: by hash, each message answers with its own entry and its own sender.
  const r = people();
  const bytes = text(), ref = await attachmentRef(bytes, 'notes.txt'), again = { ...await attachmentRef(bytes, 'again.md'), id: crypto.randomUUID() };
  const fromSam = r.post('sam', [ref]), fromAlex = r.post('alex', [again]);
  expect(r.agent.attachmentReference(ref.sha256)?.body.id).toBe(fromSam);
  expect(r.agent.attachmentReference(ref.sha256, fromAlex)).toMatchObject({ ref: { id: again.id, name: 'again.md' }, body: { id: fromAlex } });
  // Not stored here, so the answer names who holds it: Sam is offline, Alex is online.
  for (const [message, code, who] of [[fromSam, 'ATTACHMENT_HOLDER_OFFLINE', 'Sam'], [fromAlex, 'ATTACHMENT_HOLDER_NOT_SENDING', 'Alex']] as const) {
    const error = await attachmentBrowser(r.agent, ref.sha256, r.home, 0.05, message, undefined, 10).catch(e => e);
    expect(error).toMatchObject({ code });
    expect(error.message).toContain(who);
  }
}, 15_000);

test('the attachment command takes --message, and refuses one that is not a message id before it looks for anything', async () => {
  const r = people({ runner: 'down' });
  writeFileSync(join(r.agent.dir, 'room.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', roomId }));
  const good = text(), mine = await attachmentRef(good, 'notes.txt'), reused = { ...await attachmentRef(text(), 'notes.txt'), id: mine.id };
  r.post('sam', [reused]); const fromAlex = r.post('alex', [mine]);
  r.agent.files.add(good);
  // In a wake, where the command never starts a runner and saves in the wake's own folder.
  const wake = join(r.agent.dir, 'wake'); mkdirSync(wake);
  const env = { MESHROOMS_AGENT_HOME: r.home, MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wake }, before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    await expect(agentCli(['attachment', '--room', roomId, '--id', mine.id, '--wait-seconds', '1'])).rejects.toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
    for (const junk of ['the-first-one', `${device.alex}:the-first-one`, `${'g'.repeat(64)}:${fromAlex}`, `${device.alex.slice(1)}:${fromAlex}`, `:${fromAlex}`, `${device.alex}:${fromAlex}:${fromAlex}`, `${device.alex} ${fromAlex}`])
      await expect(agentCli(['attachment', '--room', roomId, '--id', mine.id, '--message', junk])).rejects.toThrow('Use --message with the id of the message that carries the attachment, from listen (or its messageKey, <device id>:<message id>, where listen shows one).');
    // The device form is taken as listen gives it, in either case; a device that sent no such message finds nothing.
    expect(await agentCli(['attachment', '--room', roomId, '--id', mine.id, '--message', `${device.alex}:${fromAlex}`.toUpperCase(), '--wait-seconds', '1'])).toMatchObject({ sha256: mine.sha256 });
    await expect(agentCli(['attachment', '--room', roomId, '--id', mine.id, '--message', `${device.sam}:${fromAlex}`, '--wait-seconds', '1'])).rejects.toThrow('That message has no such attachment');
    const saved = await agentCli(['attachment', '--room', roomId, '--id', mine.id, '--message', fromAlex.toUpperCase(), '--wait-seconds', '1']) as { path: string; sha256: string };
    expect(saved.path).toBe(join(wake, 'downloads', 'notes-2.txt'));
    expect(saved.sha256).toBe(mine.sha256);
    expect(new Uint8Array(readFileSync(saved.path))).toEqual(good);
  } finally { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});
