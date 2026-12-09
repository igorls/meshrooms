/**
 * The files a wake sends, and what a send says about them afterwards: a file is read once and only from the wake
 * folder, a retry reports the files of the message already queued, and a queued message whose files are gone is
 * reported as not sent.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, openSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { WAKE_READ_FLAGS, WAKE_TEXT_BYTES, agentCli, readTextOptions, wakeFile, wakeTextLimit } from '../agent-cli';
import { BrowserAgent, attachmentBrowser, noteAttemptDropped, noteDropped, recordAttempt, runBridge, sendBrowser, supersedeDropped, wakeSave } from '../browser-agent';
import { testDirectory } from '../test-directory';
import { attachmentRef } from '../../src/browser/files';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
const members = [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }];
const SECRET = 'A FILE FROM OUTSIDE THE WAKE FOLDER\n', NOTES = 'Notes the wake wrote.\n';
const sha256 = async (text: string) => (await attachmentRef(new TextEncoder().encode(text), 'x.txt')).sha256;

const waitFor = async (done: () => unknown, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done()) { if (Date.now() > end) throw new Error('timed out'); await Bun.sleep(25); }
};
const scratch = () => { const dir = testDirectory('bridge-wake-files'); cleanups.push(dir.cleanup); return dir.path; };

/** Wren's folder in a room where Alex asked it for something, with a wake folder in it. `start` runs its real runner on a room service that only answers status. */
function setup() {
  const home = scratch();
  const agent = new BrowserAgent(home, 'https://example.test', roomId);
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'https://example.test', roomId }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'open' }));
  const ask = crypto.randomUUID();
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{
    packet: { body: { kind: 'message', roomId, id: ask, deviceId: 'a'.repeat(64), memberId: alex, text: '@Wren send me your notes', at: Date.now() }, signature: 'sig' },
    targets: [], receipts: [] }]));
  mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
  const wake = join(agent.dir, 'wake'); mkdirSync(wake);
  const state = { stop: false }, logs: string[] = [];
  agent.command = (async (action: string) => {
    if (action !== 'status') return {};
    if (state.stop) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
    return { memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open' } };
  }) as BrowserAgent['command'];
  const start = () => {
    const bridge = runBridge(agent, line => logs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error);
    cleanups.push(async () => { state.stop = true; await bridge; });
  };
  const queued = () => readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith('.json'));
  const item = () => JSON.parse(readFileSync(join(agent.dir, 'outbox', queued()[0]!), 'utf8'));
  const storedFiles = () => existsSync(join(agent.dir, 'files')) ? readdirSync(join(agent.dir, 'files')) : [];
  return { home, agent, ask, wake, start, queued, item, storedFiles, logs };
}
/** The process as a woken harness's bridge commands run in it, until the test ends. */
function enterWake(home: string, wake: string) {
  const env = { MESHROOMS_AGENT_HOME: home, MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wake }, before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  cleanups.push(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}
/** A file outside the wake folder, on the wake folder's own volume (a hard link needs that): beside the agent's folder. */
function outsideFile(home: string, name = 'outside.txt') {
  const path = join(home, name);
  writeFileSync(path, SECRET);
  return path;
}
/** Whether this account may make a link to a file: on Windows that takes a setting or a privilege. */
function fileLink(target: string, link: string) {
  try { symlinkSync(target, link, 'file'); return true; } catch { return false; }
}

describe('a wake\'s files are read once, and only from the wake folder itself', () => {
  test('a file in a folder inside the wake folder is refused before anything is read, by every flag that takes a path', async () => {
    const { home, wake, queued, storedFiles } = setup();
    for (const folder of ['sub', 'downloads']) { mkdirSync(join(wake, folder)); writeFileSync(join(wake, folder, 'notes.txt'), NOTES); }
    enterWake(home, wake);
    let asked = 0;
    const stdin = async () => { asked++; return 'Here they are.'; };
    const id = () => crypto.randomUUID(), refusal = `During a wake, files must be in the wake folder itself (${wake}), not in a folder inside it or anywhere else: write the file there first.`;
    for (const path of [join(wake, 'sub', 'notes.txt'), join(wake, 'downloads', 'notes.txt'), `${wake}${sep}sub${sep}..${sep}notes.txt`]) {
      await expect(agentCli(['send', '--room', roomId, '--request-id', id(), '--text', '-', '--attach', path], stdin)).rejects.toThrow(refusal);
      await expect(agentCli(['send', '--room', roomId, '--request-id', id(), '--text-file', path], stdin)).rejects.toThrow(refusal);
      await expect(agentCli(['ask', '--room', roomId, '--request-id', id(), '--question', '-', '--context-file', path, '--option', 'One', '--option', 'Two'], stdin)).rejects.toThrow(refusal);
      await expect(agentCli(['ask', '--room', roomId, '--request-id', id(), '--question', '-', '--mode', 'plan-review', '--plan-file', path], stdin)).rejects.toThrow(refusal);
      expect(() => wakeFile(path, wake)).toThrow(refusal);
    }
    // Refused when the command starts: the bridge never waited on stdin.
    expect(asked).toBe(0);
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('--attach: a file swapped for another name of an outside file while the bridge waits on stdin sends nothing', async () => {
    const { home, wake, queued, storedFiles } = setup();
    const path = join(wake, 'notes.txt'), outside = outsideFile(home);
    writeFileSync(path, NOTES);
    enterWake(home, wake);
    let swapped = false;
    const sending = agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', '-', '--attach', path],
      async () => { rmSync(path); linkSync(outside, path); swapped = true; return 'Here they are.'; });
    await expect(sending).rejects.toThrow('notes.txt has a second name on disk (a hard link), so it can\'t be sent from a wake');
    expect(swapped).toBe(true);
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('--attach: a file swapped for a link to an outside file while the bridge waits on stdin sends nothing', async () => {
    const { home, wake, queued, storedFiles } = setup();
    const path = join(wake, 'notes.txt'), outside = outsideFile(home);
    if (!fileLink(outside, join(home, 'probe-link'))) return;
    writeFileSync(path, NOTES);
    enterWake(home, wake);
    const sending = agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', '-', '--attach', path],
      async () => { rmSync(path); symlinkSync(outside, path, 'file'); return 'Here they are.'; });
    await expect(sending).rejects.toThrow('During a wake, files must be in the wake folder itself');
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('--attach: what is sent is the file the wake folder holds, also after a wait on stdin', async () => {
    const { home, wake, queued, item, agent } = setup();
    const path = join(wake, 'notes.txt');
    writeFileSync(path, NOTES);
    enterWake(home, wake);
    const sending = agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', '-', '--attach', path], async () => 'Here they are.');
    sending.catch(() => undefined);
    await waitFor(() => queued().length === 1);
    expect(item().attachments).toMatchObject([{ name: 'notes.txt', sha256: await sha256(NOTES), size: NOTES.length }]);
    expect(new TextDecoder().decode(await agent.files.get(await sha256(NOTES)))).toBe(NOTES);
  }, 30_000);

  test('a text file is read the same way: swapped while the bridge waits on stdin, it is refused', async () => {
    const { home, wake, queued } = setup();
    const path = join(wake, 'context.md'), outside = outsideFile(home);
    writeFileSync(path, NOTES);
    // The option itself: --question comes from stdin first, then --context-file is read.
    const values: Record<string, string> = { '--question': '-', '--context-file': path };
    await readTextOptions(values, async () => 'Which one?', file => wakeFile(file, wake));
    expect(values).toMatchObject({ '--question': 'Which one?', '--context': NOTES.trim() });
    enterWake(home, wake);
    const ask = (stdin: () => Promise<string>) => agentCli(['ask', '--room', roomId, '--request-id', crypto.randomUUID(), '--question', '-', '--context-file', path, '--option', 'One', '--option', 'Two'], stdin);
    await expect(ask(async () => { rmSync(path); linkSync(outside, path); return 'Which one?'; })).rejects.toThrow('context.md has a second name on disk');
    expect(queued()).toEqual([]);
  }, 30_000);

  test('a file with a second name on disk is refused: a hard link in the wake folder names a file from somewhere else', async () => {
    const { home, wake, queued, storedFiles } = setup();
    const target = outsideFile(home), link = join(wake, 'linked.txt');
    linkSync(target, link);
    expect(() => wakeFile(link, wake)).toThrow('linked.txt has a second name on disk (a hard link), so it can\'t be sent from a wake');
    enterWake(home, wake);
    const id = () => crypto.randomUUID();
    await expect(agentCli(['send', '--room', roomId, '--request-id', id(), '--text', 'Here.', '--attach', link])).rejects.toThrow('has a second name on disk');
    await expect(agentCli(['send', '--room', roomId, '--request-id', id(), '--text-file', link])).rejects.toThrow('has a second name on disk');
    await expect(agentCli(['ask', '--room', roomId, '--request-id', id(), '--question', 'Go?', '--mode', 'plan-review', '--plan-file', link])).rejects.toThrow('has a second name on disk');
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
    // Once the other name is gone it is the wake's own file again.
    rmSync(target);
    expect(wakeFile(link, wake).toString()).toBe(SECRET);
  }, 30_000);

  test('wakeFile gives a regular file in the wake folder, and nothing else', () => {
    const { wake } = setup();
    const outside = scratch();
    writeFileSync(join(outside, 'notes.txt'), SECRET);
    writeFileSync(join(wake, 'notes.txt'), NOTES);
    mkdirSync(join(wake, 'folder'));
    expect(wakeFile(join(wake, 'notes.txt'), wake).toString()).toBe(NOTES);
    for (const path of [join(outside, 'notes.txt'), join(wake, 'missing.txt'), join(wake, 'folder'), wake, `${wake}${sep}folder${sep}..${sep}notes.txt`])
      expect(() => wakeFile(path, wake)).toThrow('During a wake, files must be in the wake folder');
    // The size is known before anything is read.
    expect(() => wakeFile(join(wake, 'notes.txt'), wake, size => { throw new Error(`too large at ${size}`); })).toThrow(`too large at ${NOTES.length}`);
  });
});

/**
 * What changes while wakeFile itself runs. `during` is called with the file open and nothing read yet, so what it does
 * lands between the open and the checks made after the read: where a second process of the wake would aim.
 */
describe('a wake\'s file that changes between the open and the read is refused', () => {
  const opened = (wake: string) => { const path = join(wake, 'notes.txt'); writeFileSync(path, NOTES); return path; };

  test('a second name given to the open file', () => {
    const { home, wake } = setup();
    const path = opened(wake);
    let ran = false;
    expect(() => wakeFile(path, wake, () => { linkSync(path, join(home, 'second-name.txt')); ran = true; })).toThrow('notes.txt has a second name on disk');
    expect(ran).toBe(true);
    // The same while it is a name inside the wake folder.
    rmSync(join(home, 'second-name.txt'));
    expect(() => wakeFile(path, wake, () => linkSync(path, join(wake, 'again.txt')))).toThrow('notes.txt has a second name on disk');
  });

  test('the name moved away and given to another file', () => {
    const { wake } = setup();
    const path = opened(wake);
    let ran = false;
    expect(() => wakeFile(path, wake, () => { renameSync(path, join(wake, 'was.txt')); writeFileSync(path, 'A decoy.\n'); ran = true; })).toThrow('During a wake, files must be in the wake folder itself');
    expect(ran).toBe(true);
    // Moved away and left missing, or replaced by a folder.
    rmSync(path);
    renameSync(join(wake, 'was.txt'), path);
    expect(() => wakeFile(path, wake, () => renameSync(path, join(wake, 'was.txt')))).toThrow('During a wake, files must be in the wake folder itself');
    expect(() => wakeFile(join(wake, 'was.txt'), wake, () => { renameSync(join(wake, 'was.txt'), join(wake, 'kept.txt')); mkdirSync(join(wake, 'was.txt')); })).toThrow('During a wake, files must be in the wake folder itself');
  });

  test('the name replaced by a link to the file that is open', () => {
    const { home, wake } = setup();
    const path = opened(wake), kept = join(home, 'kept.txt');
    if (!fileLink(path, join(home, 'probe-link'))) return;
    // The link leads to the very file that was read, so a check that followed it would agree.
    expect(() => wakeFile(path, wake, () => { renameSync(path, kept); symlinkSync(kept, path, 'file'); })).toThrow('During a wake, files must be in the wake folder itself');
  });

  test('the wake folder replaced by a link to itself', () => {
    const { wake } = setup();
    const path = opened(wake), moved = `${wake}-moved`;
    cleanups.push(() => { for (const remove of [rmdirSync, unlinkSync]) try { remove(wake); return; } catch { /* Not a link, or already gone. */ } });
    let swapped = false;
    const swap = () => {
      // Where an open file pins its folder, the folder cannot be moved at all, and there is nothing to refuse.
      try { renameSync(wake, moved); } catch { return; }
      symlinkSync(moved, wake, 'junction');
      swapped = true;
    };
    // Through the link the name still leads to the file that was read: only the folder itself tells.
    const read = () => wakeFile(path, wake, swap);
    if (process.platform === 'win32') { try { read(); } catch { /* Refused if the folder could be moved. */ } }
    else expect(read).toThrow('During a wake, files must be in the wake folder itself');
    if (swapped) expect(read).toThrow('During a wake, files must be in the wake folder itself');
    else expect(read().toString()).toBe(NOTES);
  });

  test('a wake folder that is a link is refused from the start', () => {
    const { home, wake } = setup();
    opened(wake);
    const link = join(home, 'wake-link');
    symlinkSync(wake, link, 'junction');
    cleanups.push(() => { for (const remove of [rmdirSync, unlinkSync]) try { remove(link); return; } catch { /* Already gone. */ } });
    expect(() => wakeFile(join(link, 'notes.txt'), link)).toThrow('During a wake, files must be in the wake folder itself');
  });

  test('a second process swapping the file as fast as it can never gets an outside file read', async () => {
    const { home, wake } = setup();
    const path = join(wake, 'notes.txt'), outside = outsideFile(home), stop = join(home, 'stop');
    writeFileSync(path, NOTES);
    // Decoy, then another name of the outside file, over and over: the decoy passes every check made before the open.
    const flipper = Bun.spawn([process.execPath, '-e', `
      const { existsSync, linkSync, renameSync, rmSync, writeFileSync } = require('node:fs');
      const [path, outside, stop] = process.argv.slice(1), next = path + '.next';
      const put = make => { try { rmSync(next, { force: true }); make(); renameSync(next, path); } catch { /* The reader had it open. */ } };
      while (!existsSync(stop)) { put(() => linkSync(outside, next)); put(() => writeFileSync(next, ${JSON.stringify(NOTES)})); }
    `, path, outside, stop], { stdout: 'ignore', stderr: 'ignore' });
    cleanups.push(async () => { writeFileSync(stop, ''); await flipper.exited; });
    await waitFor(() => statSync(outside).nlink > 1);
    let read = 0, refused = 0;
    for (let i = 0; i < 400; i++) {
      try { expect(wakeFile(path, wake).toString()).toBe(NOTES); read++; }
      catch (error) { expect((error as Error).message).toMatch(/has a second name on disk|files must be in the wake folder itself/); refused++; }
      if (i % 50 === 0) await Bun.sleep(1);
    }
    expect(read + refused).toBe(400);
    expect(refused).toBeGreaterThan(0);
  }, 60_000);

  test('a second process swapping the wake folder for a link to another folder and back never gets that folder\'s file read', async () => {
    const { home, wake } = setup();
    const outside = scratch(), path = join(wake, 'notes.txt'), stop = join(home, 'stop'), real = `${wake}.real`, link = `${wake}.link`;
    writeFileSync(path, NOTES);
    writeFileSync(join(outside, 'notes.txt'), SECRET);
    // The wake folder moved aside with a link to the outside folder in its place, then put back, over and over. It takes
    // write access beside the wake folder, which a confined wake does not have; the read holds without relying on that.
    const flipper = Bun.spawn([process.execPath, '-e', `
      const { existsSync, renameSync, rmdirSync, symlinkSync, unlinkSync } = require('node:fs');
      const [wake, outside, stop, real, link] = process.argv.slice(1);
      const attempt = step => { try { step(); } catch { /* The reader had a file open in it, or the other half has not run. */ } };
      while (!existsSync(stop)) {
        attempt(() => symlinkSync(outside, link, 'junction'));
        attempt(() => { renameSync(wake, real); renameSync(link, wake); });
        attempt(() => { (process.platform === 'win32' ? rmdirSync : unlinkSync)(wake); renameSync(real, wake); });
      }
    `, wake, outside, stop, real, link], { stdout: 'ignore', stderr: 'ignore' });
    const settle = async () => {
      writeFileSync(stop, ''); await flipper.exited;
      // Whatever the last swap left: the links go first, never what they lead to, and the wake folder is put back.
      for (const name of [link, wake]) for (const remove of [unlinkSync, rmdirSync]) try { if (lstatSync(name).isSymbolicLink()) remove(name); } catch { /* Not a link, or gone. */ }
      if (existsSync(real)) renameSync(real, wake);
    };
    cleanups.push(settle);
    await waitFor(() => existsSync(real) || existsSync(link));
    let read = 0, refused = 0;
    for (let i = 0; i < 1_000; i++) {
      try { expect(wakeFile(path, wake).toString()).toBe(NOTES); read++; }
      catch (error) { expect((error as Error).message).toContain('files must be in the wake folder itself'); refused++; }
      if (i % 50 === 0) await Bun.sleep(1);
    }
    expect(read + refused).toBe(1_000);
    expect(refused).toBeGreaterThan(0);
    await settle();
    expect(wakeFile(path, wake).toString()).toBe(NOTES);
  }, 60_000);
});

/** Gives Wren's folder the device id ME, as its key file would once the runner made it. */
const ME = 'd'.repeat(64), ALEX_DEVICE = 'a'.repeat(64);
const own = (agent: BrowserAgent) => writeFileSync(join(agent.dir, 'identity.json'), JSON.stringify({ id: ME }));
/** Stores a message as the runner would once signed: from `deviceId`, under `id`, with `receipts` from devices that have it. */
function storeMessage(agent: BrowserAgent, id: string, deviceId: string, fields: { text?: string; attachments?: unknown; memberId?: string; receipts?: string[] } = {}) {
  const file = join(agent.dir, 'messages.json'), stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.push({ packet: { body: { kind: 'message', roomId, id, deviceId, memberId: fields.memberId ?? wren, text: fields.text ?? 'x', at: Date.now(), ...(fields.attachments ? { attachments: fields.attachments } : {}) }, signature: 'sig' }, targets: [], receipts: fields.receipts ?? [] });
  writeFileSync(file, JSON.stringify(stored));
}

describe('what a send reports about its files', () => {
  test('a request id another device\'s message also has is not this send: it is queued, and reports its own files and delivery', async () => {
    for (const keyed of [false, true]) {
      const { agent, ask, queued, item } = setup();
      if (keyed) own(agent);
      const id = crypto.randomUUID();
      // Alex's message under the same caller-chosen id, with a file of its own, already delivered.
      const theirs = await attachmentRef(new TextEncoder().encode(SECRET), 'theirs.txt');
      storeMessage(agent, id, ALEX_DEVICE, { memberId: alex, text: 'theirs', attachments: [theirs], receipts: [ME] });
      const file = join(scratch(), 'notes.txt');
      writeFileSync(file, NOTES);
      const sending = sendBrowser(agent, 'Here they are.', ask, id, [file]);
      sending.catch(() => undefined);
      await waitFor(() => queued().length === 1);
      const held = item();
      expect(held.attachments).toMatchObject([{ name: 'notes.txt', sha256: await sha256(NOTES) }]);
      // Once this device's own message is stored and delivered, that is what the send reports.
      own(agent);
      storeMessage(agent, id, ME, { text: held.text, attachments: held.attachments, receipts: [ALEX_DEVICE] });
      const result = await sending;
      expect(result).toMatchObject({ messageId: id, status: 'stored-remotely', devices: 1, attachments: held.attachments });
      expect(JSON.stringify(result)).not.toContain(theirs.sha256);
    }
  }, 60_000);

  test('every caller that joined an attempt hears the runner drop it, also when a new attempt under the id starts before they wake', async () => {
    const { agent, ask, queued } = setup();
    const file = join(scratch(), 'notes.txt');
    writeFileSync(file, NOTES);
    const id = crypto.randomUUID(), outbox = join(agent.dir, 'outbox');
    const reason = 'This message was not sent: the files attached to it are no longer stored on this device. Send it again.';
    const settle = (sending: Promise<unknown>) => sending.then(() => 'sent', (error: Error) => error.message);
    const first = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await waitFor(() => queued().length === 1);
    const again = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await Bun.sleep(400);
    // As the runner drops it: the notes first, then the outbox entry.
    const dropped = queued()[0]!;
    noteDropped(outbox, id, reason); noteAttemptDropped(outbox, dropped, reason);
    unlinkSync(join(outbox, dropped));
    // A third attempt starts at once, before either waiter wakes from its wait: it clears the request-wide note and
    // queues an entry of its own, and neither of the first two takes its state for theirs.
    const third = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await waitFor(() => queued().length === 1);
    expect(queued()[0]).not.toBe(dropped);
    expect(existsSync(join(outbox, `${id}.dropped`))).toBe(false);
    expect(await Promise.all([first, again])).toEqual([reason, reason]);
    // The third waits on its own attempt: dropped in turn, it hears its own reason.
    const later = 'This was not done: the room is paused.', current = queued()[0]!;
    noteDropped(outbox, id, later); noteAttemptDropped(outbox, current, later);
    unlinkSync(join(outbox, current));
    expect(await third).toBe(later);
  }, 30_000);

  test('paired with a runner from before attempt notes (only the request-wide note), every caller still hears its own attempt\'s drop', async () => {
    const { agent, ask, queued } = setup();
    const file = join(scratch(), 'notes.txt');
    writeFileSync(file, NOTES);
    const id = crypto.randomUUID(), outbox = join(agent.dir, 'outbox');
    const settle = (sending: Promise<unknown>) => sending.then(() => 'sent', (error: Error) => error.message);
    // As an older runner drops a message: the request-wide note, then the outbox entry, and nothing under the attempt.
    const legacyDrop = (reason: string) => { const entry = queued()[0]!; noteDropped(outbox, id, reason); unlinkSync(join(outbox, entry)); return entry; };
    // Alone: the caller hears it, not queued-for-bridge after its wait.
    const alone = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await waitFor(() => queued().length === 1);
    legacyDrop('This was not done: the room is paused.');
    expect(await alone).toBe('This was not done: the room is paused.');
    // Two callers on one attempt, and a third attempt started the moment the entry is gone, before either wakes.
    const reason = 'This message was not sent: the files attached to it are no longer stored on this device. Send it again.';
    const first = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await waitFor(() => queued().length === 1);
    const again = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await Bun.sleep(400);
    const dropped = legacyDrop(reason);
    const third = settle(sendBrowser(agent, 'Here they are.', ask, id, [file]));
    await waitFor(() => queued().length === 1);
    expect(queued()[0]).not.toBe(dropped);
    expect(await Promise.all([first, again])).toEqual([reason, reason]);
    // The third, dropped in turn by the same older runner, hears its own reason, not the first two's.
    legacyDrop('This was not done: the member was removed.');
    expect(await third).toBe('This was not done: the member was removed.');
  }, 30_000);

  test('when an attempt is refused and a retry under the same request id succeeds before the first callers wake, the first callers still hear their refusal', async () => {
    for (const runner of ['legacy', 'current'] as const) {
      const { agent, ask, queued, item } = setup();
      own(agent);
      const dir = scratch(), firstFile = join(dir, 'draft.txt'), secondFile = join(dir, 'final.txt');
      writeFileSync(firstFile, NOTES);
      writeFileSync(secondFile, 'The repaired attachment.\n');
      const id = crypto.randomUUID(), outbox = join(agent.dir, 'outbox');
      const reason = 'This message was not sent: the files attached to it are no longer stored on this device. Send it again.';
      const settle = (sending: Promise<unknown>) => sending.then(value => value, (error: Error) => error.message);
      const first = settle(sendBrowser(agent, 'Here they are.', ask, id, [firstFile]));
      await waitFor(() => queued().length === 1);
      const again = settle(sendBrowser(agent, 'Here they are.', ask, id, [firstFile]));
      // Both waiters on attempt A are now inside their 300 ms poll sleep.
      await Bun.sleep(40);
      const droppedEntry = queued()[0]!;
      noteDropped(outbox, id, reason);
      if (runner === 'current') noteAttemptDropped(outbox, droppedEntry, reason);
      unlinkSync(join(outbox, droppedEntry));
      // Retry B starts immediately, gets signed and delivered before A's callers resume.
      const retry = sendBrowser(agent, 'Here they are.', ask, id, [secondFile]);
      retry.catch(() => undefined);
      await waitFor(() => queued().length === 1);
      const retryEntry = queued()[0]!, heldB = item();
      expect(retryEntry).not.toBe(droppedEntry);
      unlinkSync(join(outbox, retryEntry));
      storeMessage(agent, id, ME, { text: heldB.text, attachments: heldB.attachments, receipts: [ALEX_DEVICE] });
      const [outA1, outA2, outB] = await Promise.all([first, again, retry]);
      expect([outA1, outA2]).toEqual([reason, reason]);
      expect(outB).toMatchObject({ messageId: id, status: 'stored-remotely', devices: 1, attachments: heldB.attachments });
      expect(heldB.attachments).toMatchObject([{ name: 'final.txt' }]);
    }
  }, 30_000);

  test('supersedeDropped ignores a missing legacy note and surfaces a rename storage failure instead of leaving stale state', () => {
    const outbox = scratch(), id = crypto.randomUUID();
    // Missing note is a no-op.
    expect(() => supersedeDropped(outbox, id, 1000)).not.toThrow();
    noteDropped(outbox, id, 'earlier refusal');
    const fail = (code: string) => () => {
      throw Object.assign(new Error(`${code}: rename failed`), { code, syscall: 'rename' });
    };
    for (const code of ['EACCES', 'EPERM', 'EROFS']) {
      expect(() => supersedeDropped(outbox, id, 2000, fail(code))).toThrow(`${code}: rename failed`);
      expect(readFileSync(join(outbox, `${id}.dropped`), 'utf8')).toBe('earlier refusal');
    }
    // An ENOENT race during rename is harmless; a real rename archives the note cleanly.
    supersedeDropped(outbox, id, 2000);
    expect(existsSync(join(outbox, `${id}.dropped`))).toBe(false);
    expect(readFileSync(join(outbox, `${id}.before-2000.dropped`), 'utf8')).toBe('earlier refusal');
    // When the previous attempt timestamp is recorded on disk, the legacy note is moved straight to that attempt's note.
    recordAttempt(outbox, id, 2000);
    noteDropped(outbox, id, 'exact attempt refusal');
    supersedeDropped(outbox, id, 2001);
    expect(existsSync(join(outbox, `${id}.dropped`))).toBe(false);
    expect(readFileSync(join(outbox, `2000-${id}.dropped`), 'utf8')).toBe('exact attempt refusal');
  });

  test('across two separate processes with a backward wall-clock jump, an old runner\'s refusal stays with attempt A while retry B succeeds', async () => {
    const { home, agent, ask, queued, item } = setup();
    own(agent);
    const dir = scratch(), firstFile = join(dir, 'draft.txt'), secondFile = join(dir, 'final.txt');
    writeFileSync(firstFile, NOTES);
    writeFileSync(secondFile, 'The repaired attachment.\n');
    const id = crypto.randomUUID(), outbox = join(agent.dir, 'outbox');
    const reason = 'This message was not sent: the files attached to it are no longer stored on this device. Send it again.';
    const mod = resolve(import.meta.dir, '../browser-agent.ts');
    const worker = join(dir, 'sender.ts');
    writeFileSync(worker, [
      `import { BrowserAgent, sendBrowser } from ${JSON.stringify(mod)};`,
      `const [home, roomId, ask, id, file, clock] = process.argv.slice(2);`,
      `const agent = new BrowserAgent(home!, 'https://example.test', roomId!);`,
      `try {`,
      `  const result = await sendBrowser(agent, 'Here they are.', ask, id!, [file!], {}, () => Number(clock));`,
      `  process.stdout.write(JSON.stringify({ ok: true, result }));`,
      `} catch (error) {`,
      `  process.stdout.write(JSON.stringify({ ok: false, error: (error as Error).message }));`,
      `}`,
    ].join('\n'));
    const runSender = (file: string, clockMs: number) => new Promise<{ ok: boolean; result?: unknown; error?: string }>((done, reject) => {
      const child = spawn(process.execPath, [worker, home, roomId, ask, id, file, String(clockMs)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      cleanups.push(() => { if (child.exitCode === null) child.kill(); });
      let out = '', err = '';
      child.stdout.on('data', chunk => { out += String(chunk); });
      child.stderr.on('data', chunk => { err += String(chunk); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0 || !out) reject(new Error(`sender exited ${code}: ${err || out}`));
        else done(JSON.parse(out));
      });
    });

    // Process 1 starts at simulated clock 2_000_000 and queues 2000000-<id>.json.
    const procA = runSender(firstFile, 2_000_000);
    await waitFor(() => queued().length === 1);
    const entryA = queued()[0]!;
    expect(entryA).toBe(`2000000-${id}.json`);
    await Bun.sleep(60);

    // Old runner drops attempt A: writes only <id>.dropped and removes A's queue entry.
    noteDropped(outbox, id, reason);
    unlinkSync(join(outbox, entryA));

    // Process 2 starts as a separate OS process after a backward clock jump to 1_000_000.
    const procB = runSender(secondFile, 1_000_000);
    await waitFor(() => queued().length === 1);
    const entryB = queued()[0]!, heldB = item();
    expect(entryB).toBe(`2000001-${id}.json`);
    expect(readFileSync(join(outbox, `2000000-${id}.dropped`), 'utf8')).toBe(reason);

    // Old runner signs and delivers retry B before process 1 wakes up.
    unlinkSync(join(outbox, entryB));
    storeMessage(agent, id, ME, { text: heldB.text, attachments: heldB.attachments, receipts: [ALEX_DEVICE] });

    const [outA, outB] = await Promise.all([procA, procB]);
    expect(outA).toEqual({ ok: false, error: reason });
    expect(outB).toMatchObject({ ok: true, result: { messageId: id, status: 'stored-remotely', devices: 1, attachments: heldB.attachments } });
    expect(heldB.attachments).toMatchObject([{ name: 'final.txt' }]);
  }, 30_000);

  test('a wake\'s retry reads no file: a file grown past the limit after the first send was queued does not fail the retry', async () => {
    const { home, agent, wake, queued, item } = setup();
    own(agent);
    const path = join(wake, 'notes.txt'), id = crypto.randomUUID();
    writeFileSync(path, NOTES);
    enterWake(home, wake);
    const send = () => agentCli(['send', '--room', roomId, '--request-id', id, '--text', 'Here they are.', '--attach', path]);
    const first = send();
    first.catch(() => undefined);
    await waitFor(() => queued().length === 1);
    const held = item();
    // The temporary input changes after it was accepted: larger than any attachment may be.
    writeFileSync(path, Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));
    const retry = send();
    retry.catch(() => undefined);
    await Bun.sleep(400);
    storeMessage(agent, id, ME, { text: held.text, attachments: held.attachments, receipts: [ALEX_DEVICE] });
    const [original, again] = await Promise.all([first, retry]);
    expect(original).toMatchObject({ messageId: id, status: 'stored-remotely', attachments: held.attachments });
    expect(again).toEqual(original);
    // And once it is stored, the file may be anything: a second name on disk is never even looked at.
    rmSync(path); linkSync(outsideFile(home), path);
    expect(await send()).toEqual(original);
    expect(queued()).toHaveLength(1);
  }, 30_000);

  test('a wake\'s send with too many files is refused for the count before any file is read', async () => {
    const { home, wake, queued, storedFiles } = setup();
    // Each one a file wakeFile would refuse (a second name of an outside file): the count is refused first.
    for (const n of [1, 2, 3, 4, 5]) linkSync(outsideFile(home, `outside-${n}.txt`), join(wake, `linked-${n}.txt`));
    enterWake(home, wake);
    const attach = [1, 2, 3, 4, 5].flatMap(n => ['--attach', join(wake, `linked-${n}.txt`)]);
    await expect(agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', 'Five.', ...attach])).rejects.toThrow('Attach up to 4 files per message.');
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('a retry while the first send is still queued reports the queued message\'s files, and stores nothing new', async () => {
    const { agent, ask, queued, item, storedFiles } = setup();
    own(agent);
    const file = join(scratch(), 'notes.txt');
    writeFileSync(file, NOTES);
    const id = crypto.randomUUID();
    const first = sendBrowser(agent, 'Here they are.', ask, id, [file]);
    first.catch(() => undefined);
    await waitFor(() => queued().length === 1);
    const held = item();
    const again = sendBrowser(agent, 'Here they are.', ask, id, [file]);
    again.catch(() => undefined);
    // As the runner stores it once signed and a device has it: both sends then return.
    const stored = JSON.parse(readFileSync(join(agent.dir, 'messages.json'), 'utf8'));
    stored.push({ packet: { body: { kind: 'message', roomId, id, deviceId: 'd'.repeat(64), memberId: wren, text: held.text, at: Date.now(), attachments: held.attachments }, signature: 'sig' }, targets: [], receipts: ['a'.repeat(64)] });
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(stored));
    const [original, retry] = await Promise.all([first, again]);
    expect(queued()).toHaveLength(1);
    expect(storedFiles()).toHaveLength(1);
    expect(original).toMatchObject({ messageId: id, status: 'stored-remotely', attachments: held.attachments });
    expect(retry).toEqual(original);
    // And a retry once it is stored reports the stored message's.
    expect(await sendBrowser(agent, 'Here they are.', ask, id, [file])).toEqual(original);
  }, 30_000);

  test('a note left about an earlier try is not the answer to a new one: a retry under the same id queues and waits for its own outcome', async () => {
    const { agent, ask, queued, item } = setup();
    const outbox = join(agent.dir, 'outbox'), id = crypto.randomUUID(), stale = 'This message was not sent: the files attached to it are no longer stored on this device. Send it again.';
    // The first try was dropped after its command had stopped waiting, so nobody read why.
    noteDropped(outbox, id, stale);
    const outcome = (sending: Promise<unknown>) => { let settled: unknown; sending.then(value => { settled = value; }, (error: Error) => { settled = error.message; }); return () => settled; };
    const retry = outcome(sendBrowser(agent, 'Here they are.', ask, id));
    await waitFor(() => queued().length === 1);
    expect(item()).toMatchObject({ id, text: 'Here they are.' });
    expect(existsSync(join(outbox, `${id}.dropped`))).toBe(false);
    await Bun.sleep(700);
    expect(retry()).toBeUndefined();
    // What the runner notes about this try is still told.
    noteDropped(outbox, id, 'This was not done: the room is paused.'); noteAttemptDropped(outbox, queued()[0]!, 'This was not done: the room is paused.');
    await waitFor(() => retry() !== undefined);
    expect(retry()).toBe('This was not done: the room is paused.');
  }, 30_000);

  test('a queued message whose file is gone when the runner comes to sign it is reported as not sent', async () => {
    const { agent, ask, queued, start, logs } = setup();
    const file = join(scratch(), 'notes.txt');
    writeFileSync(file, NOTES);
    const id = crypto.randomUUID();
    const sending = sendBrowser(agent, 'Here they are.', ask, id, [file]);
    const outcome = sending.then(() => 'sent', (error: Error) => error.message);
    await waitFor(() => queued().length === 1);
    rmSync(agent.files.path(await sha256(NOTES)));
    await agent.ensureIdentity();
    start();
    expect(await outcome).toBe('This message was not sent: the files attached to it are no longer stored on this device. Send it again.');
    expect(queued()).toEqual([]);
    expect(agent.messages().some(m => m.packet.body.id === id)).toBe(false);
    expect(logs.some(line => line.includes(`dropped message ${id}: its files are missing`))).toBe(true);
  }, 30_000);
});

/** Alex's message with `name` attached, stored in Wren's room, and its bytes held: what `attachment` saves in a wake. */
async function shared(agent: BrowserAgent, name = 'report.txt', content = 'The report Alex shared.\n') {
  const bytes = new TextEncoder().encode(content), ref = await attachmentRef(bytes, name);
  const file = join(agent.dir, 'messages.json'), held = JSON.parse(readFileSync(file, 'utf8'));
  held.push({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text: name, at: Date.now(), attachments: [ref] }, signature: 'sig' }, targets: [], receipts: [] });
  writeFileSync(file, JSON.stringify(held));
  agent.files.add(bytes);
  return { ref, bytes, content };
}
/** A folder link, if this account may make one (on Windows, a junction). */
function folderLink(target: string, link: string) {
  try { symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); return true; } catch { return false; }
}
const saveRefusal = (wake: string) => `During a wake, attachments are saved in ${join(wake, 'downloads')}, which must be a folder in the wake folder itself, not a link`;

describe('a wake saves attachments only into a real downloads folder in the wake folder, and never over anything', () => {
  test('downloads missing: it is made in the wake folder, and the file is created there, readable only by its owner', async () => {
    const { home, agent, wake } = setup();
    const { ref, content } = await shared(agent);
    enterWake(home, wake);
    const saved = await agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1']) as { path: string };
    expect(saved.path).toBe(join(wake, 'downloads', 'report.txt'));
    expect(readFileSync(saved.path, 'utf8')).toBe(content);
    expect(lstatSync(join(wake, 'downloads')).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    // A second save of the same file never replaces the first.
    expect((await agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1']) as { path: string }).path).toBe(join(wake, 'downloads', 'report-2.txt'));
  }, 30_000);

  test('downloads is a link to a folder outside the wake: refused before anything is written, the outside folder untouched', async () => {
    const { home, agent, wake } = setup();
    const { ref } = await shared(agent);
    const outside = join(home, 'elsewhere'); mkdirSync(outside);
    if (!folderLink(outside, join(wake, 'downloads'))) return;
    enterWake(home, wake);
    await expect(agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1'])).rejects.toThrow(saveRefusal(wake));
    await expect(attachmentBrowser(agent, ref.id, join(wake, 'downloads'), 1, undefined, wake)).rejects.toThrow(saveRefusal(wake));
    expect(() => wakeSave(wake, 'report.txt', new Uint8Array([1]))).toThrow(saveRefusal(wake));
    expect(readdirSync(outside)).toEqual([]);
  }, 30_000);

  test('downloads is a file, or a link to one: refused, and the file is not written', async () => {
    const { home, agent, wake } = setup();
    const { ref } = await shared(agent);
    writeFileSync(join(wake, 'downloads'), NOTES);
    enterWake(home, wake);
    await expect(agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1'])).rejects.toThrow(saveRefusal(wake));
    expect(readFileSync(join(wake, 'downloads'), 'utf8')).toBe(NOTES);
    rmSync(join(wake, 'downloads'));
    const outside = outsideFile(home);
    if (!fileLink(outside, join(wake, 'downloads'))) return;
    await expect(agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1'])).rejects.toThrow(saveRefusal(wake));
    expect(readFileSync(outside, 'utf8')).toBe(SECRET);
  }, 30_000);

  test('a link at the file\'s name in downloads is never written through, whether its target exists or not', async () => {
    const { home, agent, wake } = setup();
    const { ref, content } = await shared(agent);
    mkdirSync(join(wake, 'downloads'));
    const outside = outsideFile(home), missing = join(home, 'planted.txt'), folder = join(home, 'elsewhere');
    mkdirSync(folder);
    if (!fileLink(outside, join(wake, 'downloads', 'report.txt'))) return;
    symlinkSync(missing, join(wake, 'downloads', 'report-2.txt'), 'file');
    if (!folderLink(folder, join(wake, 'downloads', 'report-3.txt'))) mkdirSync(join(wake, 'downloads', 'report-3.txt'));
    enterWake(home, wake);
    const saved = await agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1']) as { path: string };
    expect(saved.path).toBe(join(wake, 'downloads', 'report-4.txt'));
    expect(readFileSync(saved.path, 'utf8')).toBe(content);
    expect(readFileSync(outside, 'utf8')).toBe(SECRET);
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(folder)).toEqual([]);
    expect(lstatSync(join(wake, 'downloads', 'report.txt')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(wake, 'downloads', 'report-2.txt')).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(wake, 'downloads')).sort()).toEqual(['report-2.txt', 'report-3.txt', 'report-4.txt', 'report.txt']);
  }, 30_000);

  test('a storage failure is told as itself, not as a downloads folder to remove', async () => {
    const { home, agent, wake } = setup();
    const { ref } = await shared(agent);
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    mkdirSync(join(wake, 'downloads'), { mode: 0o500 });
    cleanups.push(() => chmodSync(join(wake, 'downloads'), 0o700));
    enterWake(home, wake);
    const error = await agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1']).catch((e: Error) => e) as Error & { code?: string };
    expect(error.message).toStartWith(`The attachment could not be saved in ${join(wake, 'downloads')}: `);
    expect(error.message).toContain('EACCES');
    expect(error.message).not.toContain('remove whatever else is at that name');
    expect(error.code).toBe('EACCES');
    expect(readdirSync(join(wake, 'downloads'))).toEqual([]);
  }, 30_000);

  test('when atomic hard-link placement fails, existing files and links are untouched, the staging file is cleaned up, and a clear save error is reported', () => {
    const { home, wake } = setup();
    const downloads = join(wake, 'downloads');
    mkdirSync(downloads);
    writeFileSync(join(downloads, 'report.txt'), NOTES);
    const missing = join(home, 'never-created.txt');
    const hadDangling = fileLink(missing, join(downloads, 'report-2.txt'));
    const expectedEntries = hadDangling ? ['report-2.txt', 'report.txt'] : ['report.txt'];
    for (const code of ['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EXDEV'] as const) {
      const failLink = () => {
        throw Object.assign(new Error(`${code}: link not permitted`), { code, syscall: 'link' });
      };
      let caught: (Error & { code?: string }) | undefined;
      try { wakeSave(wake, 'report.txt', new TextEncoder().encode('new bytes'), failLink); }
      catch (error) { caught = error as Error & { code?: string }; }
      expect(caught).toBeDefined();
      expect(caught!.code).toBe(code);
      expect(caught!.message).toStartWith(`The attachment could not be saved in ${downloads}: `);
      expect(caught!.message).toContain(`${code}: link not permitted`);
      expect(caught!.message).not.toContain('remove whatever else is at that name');
      expect(readFileSync(join(downloads, 'report.txt'), 'utf8')).toBe(NOTES);
      expect(existsSync(missing)).toBe(false);
      expect(readdirSync(downloads).sort()).toEqual(expectedEntries);
    }
  });

  test('when Windows holds a created file during cleanup, cleanup failure and the confirmed remaining owned file are reported without claiming nothing was saved', () => {
    const { wake } = setup();
    const downloads = join(wake, 'downloads');
    const busy = (entry: string) => Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${entry}'`), { code: 'EBUSY', syscall: 'unlink' });

    // 1. Primary link failure + staging file held on unlink: reports both, names the confirmed staging file, never says nothing was saved.
    let err1: (Error & { code?: string; remainingFiles?: string[] }) | undefined;
    try {
      wakeSave(wake, 'report.txt', new TextEncoder().encode(NOTES), {
        link: () => { throw Object.assign(new Error('EPERM: link denied'), { code: 'EPERM', syscall: 'link' }); },
        unlink: entry => { throw busy(entry); },
      });
    } catch (error) { err1 = error as typeof err1; }
    expect(err1).toBeDefined();
    expect(err1!.code).toBe('EBUSY');
    expect(err1!.remainingFiles).toHaveLength(1);
    expect(err1!.remainingFiles![0]).toStartWith(join(downloads, '.download-'));
    expect(existsSync(err1!.remainingFiles![0]!)).toBe(true);
    expect(err1!.message).toContain('EPERM: link denied; cleanup also failed (EBUSY:');
    expect(err1!.message).toContain(`The remaining file is ${err1!.remainingFiles![0]}.`);
    expect(err1!.message).not.toContain('Nothing was saved');
    expect(err1!.message).not.toContain('remove whatever else is at that name');
    unlinkSync(err1!.remainingFiles![0]!);

    // 2. Link succeeds, then staging unlink hits EBUSY while destination rollback unlink succeeds: only staging file remains and is named.
    let err2: (Error & { code?: string; remainingFiles?: string[] }) | undefined;
    try {
      wakeSave(wake, 'report.txt', new TextEncoder().encode(NOTES), {
        unlink: entry => {
          if (entry.startsWith('.download-')) throw busy(entry);
          unlinkSync(entry);
        },
      });
    } catch (error) { err2 = error as typeof err2; }
    expect(err2).toBeDefined();
    expect(err2!.code).toBe('EBUSY');
    expect(err2!.remainingFiles).toHaveLength(1);
    expect(existsSync(join(downloads, 'report.txt'))).toBe(false);
    expect(existsSync(err2!.remainingFiles![0]!)).toBe(true);
    expect(err2!.message).toContain('cleanup failed (EBUSY:');
    expect(err2!.message).toContain(`The remaining file is ${err2!.remainingFiles![0]}.`);
    expect(err2!.message).not.toContain('Nothing was saved');
    expect(err2!.message).not.toContain('remove whatever else is at that name');
    unlinkSync(err2!.remainingFiles![0]!);

    // 3. Unlink fails after the name was swapped for an unowned file: reports cleanup failure without naming the unowned file.
    let err3: (Error & { code?: string; remainingFiles?: string[] }) | undefined;
    try {
      wakeSave(wake, 'report.txt', new TextEncoder().encode(NOTES), {
        link: () => { throw Object.assign(new Error('EPERM: link denied'), { code: 'EPERM', syscall: 'link' }); },
        unlink: entry => {
          unlinkSync(entry);
          writeFileSync(entry, 'someone else');
          throw busy(entry);
        },
      });
    } catch (error) { err3 = error as typeof err3; }
    expect(err3).toBeDefined();
    expect(err3!.remainingFiles).toEqual([]);
    expect(err3!.message).toContain('The remaining file could not be confirmed as the one created.');
    expect(err3!.message).not.toContain('Nothing was saved');
    expect(err3!.message).not.toMatch(/remov/i);
  });

  test('when the staging file cannot be inspected for cleanup, the save preserves both errors and leaves it in place', () => {
    const { wake } = setup();
    const noSpace = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const denied = Object.assign(new Error('cannot inspect the staged file'), { code: 'EACCES' });
    let placementAttempted = false;
    let failure: (Error & { code?: string; remainingFiles?: string[] }) | undefined;
    try {
      wakeSave(wake, 'report.txt', new TextEncoder().encode(NOTES), {
        link: () => { placementAttempted = true; throw noSpace; },
        inspect: path => {
          if (placementAttempted) throw denied;
          return lstatSync(path, { bigint: true });
        },
      });
    } catch (error) { failure = error as typeof failure; }
    expect(failure?.cause).toBe(noSpace);
    expect(failure?.code).toBe('EACCES');
    expect(failure?.message).toContain('cannot inspect the staged file');
    expect(failure?.message).not.toMatch(/nothing was saved|remov/i);
    expect(failure?.remainingFiles).toEqual([]);
    const downloads = join(wake, 'downloads');
    const files = readdirSync(downloads);
    expect(files).toHaveLength(1);
    expect(files[0]).toStartWith('.download-');
    expect(readFileSync(join(downloads, files[0]!), 'utf8')).toBe(NOTES);
  });

  test('a wake folder that is itself a link is refused', async () => {
    const { home, agent, wake } = setup();
    const { ref } = await shared(agent);
    const link = join(home, 'wake-link');
    if (!folderLink(wake, link)) return;
    await expect(attachmentBrowser(agent, ref.id, join(link, 'downloads'), 1, undefined, link)).rejects.toThrow(saveRefusal(link));
    expect(existsSync(join(wake, 'downloads'))).toBe(false);
  }, 30_000);
});

describe('a wake\'s send --attach says nothing about paths outside the wake folder, and wakeFile reads only what it checked', () => {
  test('--attach: a missing name, a link to a missing file and a link to an outside file are refused in the same words, and nothing is read', async () => {
    const { home, wake, queued, storedFiles } = setup();
    const outside = outsideFile(home);
    if (!fileLink(outside, join(wake, 'to-outside.txt'))) return;
    symlinkSync(join(home, 'no-such.txt'), join(wake, 'to-missing.txt'), 'file');
    enterWake(home, wake);
    const refusal = `During a wake, files must be in the wake folder itself (${wake}), not in a folder inside it or anywhere else: write the file there first.`;
    const said: string[] = [];
    for (const name of ['missing.txt', 'to-missing.txt', 'to-outside.txt']) {
      const error = await agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', 'Here.', '--attach', join(wake, name)]).catch((e: Error) => e);
      said.push((error as Error).message);
    }
    expect(said).toEqual([refusal, refusal, refusal]);
    expect(said.some(message => message.includes('Cannot read'))).toBe(false);
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('wakeFile opens without following a link and without waiting on a pipe: a link at the name fails the open itself', () => {
    const { home, wake } = setup();
    const path = join(wake, 'notes.txt'), outside = outsideFile(home);
    if (process.platform === 'win32' || !fileLink(outside, path)) return;
    expect(WAKE_READ_FLAGS & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    expect(WAKE_READ_FLAGS & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
    // What the open does when a link is put at the name after wakeFile's look at it.
    expect(() => openSync(path, WAKE_READ_FLAGS)).toThrow(expect.objectContaining({ code: 'ELOOP' }));
    expect(() => wakeFile(path, wake)).toThrow('During a wake, files must be in the wake folder itself');
    // A pipe put there: the open returns at once instead of waiting for a writer, and the file is refused.
    const pipe = join(wake, 'pipe.txt');
    if (Bun.spawnSync(['mkfifo', pipe]).exitCode !== 0) return;
    closeSync(openSync(pipe, WAKE_READ_FLAGS));
    expect(() => wakeFile(pipe, wake)).toThrow('During a wake, files must be in the wake folder itself');
  });

  test('wakeFile reads no more than the size it checked: a file that grows while it is read is refused', () => {
    const { wake } = setup();
    const path = join(wake, 'notes.txt');
    writeFileSync(path, NOTES);
    expect(() => wakeFile(path, wake, () => appendFileSync(path, SECRET))).toThrow('During a wake, files must be in the wake folder itself');
  });

  test('a text file over the wake limit is refused before it is read, by every option that reads one', async () => {
    const { home, wake, queued } = setup();
    const path = join(wake, 'big.md');
    writeFileSync(path, Buffer.alloc(WAKE_TEXT_BYTES + 1, 'a'));
    enterWake(home, wake);
    const too = `big.md is larger than 1 MB; give text files of 1 MB or less.`;
    await expect(agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text-file', path])).rejects.toThrow(too);
    await expect(agentCli(['ask', '--room', roomId, '--request-id', crypto.randomUUID(), '--question', 'Which?', '--context-file', path, '--option', 'One', '--option', 'Two'])).rejects.toThrow(too);
    await expect(agentCli(['ask', '--room', roomId, '--request-id', crypto.randomUUID(), '--question', 'Which?', '--mode', 'plan-review', '--plan-file', path])).rejects.toThrow(too);
    expect(queued()).toEqual([]);
    // At the limit it is read.
    writeFileSync(path, Buffer.alloc(WAKE_TEXT_BYTES, 'a'));
    expect(wakeFile(path, wake, wakeTextLimit(path)).length).toBe(WAKE_TEXT_BYTES);
  }, 30_000);
});
