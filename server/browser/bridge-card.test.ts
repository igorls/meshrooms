/** Agent cards on the bridge (#407): `send --card`, what `listen` and a wake's context show of one, and what never happens to its HTML. */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { CARD_NEEDS_REAL_TEXT, CARD_NEEDS_TEXT, cardDraft, cardFallbackProblem, cardFileName, readCardFile } from '../agent-card';
import { agentCli, wakeCardBytes, wakeFile, wakeGuard } from '../agent-cli';
import { checkAgyCommand } from '../agy-confinement';
import { BrowserAgent, attachmentBrowser, listenSnapshot, runBridge, sendBrowser, type Stored } from '../browser-agent';
import { localMessages } from '../person';
import { testDirectory } from '../test-directory';
import { DAEMON_RECORD, ROOM_STOPPED, daemonSupervises } from '../agent-daemon';
import { wakeContextText } from '../wake-context';
import { CARD_MAX_BYTES, messageCard } from '../../src/browser/card';
import { attachmentRef, attachmentText, validAttachments, type AttachmentRef } from '../../src/browser/files';
import { retractedStub } from '../../src/browser/retractions';
import { inHome } from './bridge-runner-kit';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const roomId = crypto.randomUUID(), alex = crypto.randomUUID(), wren = crypto.randomUUID();
const members = [{ id: alex, name: 'Alex', role: 'human' }, { id: wren, name: 'Wren', role: 'agent', operatorId: alex }];
/** A card as an agent would write it. The marker is what must never show up outside the attachment itself. */
const MARKER = 'CARD-HTML-MARKER-7f3a';
const HTML = `<div class="ui-card"><p class="ui-label">Build 412</p><p class="ui-kpi">318</p><script>document.title = '${MARKER}'</script></div>\n`;
const FALLBACK = 'Build 412 passed: 318 tests, 0 failures.';

const waitFor = async (done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done()) { if (Date.now() > end) throw new Error('timed out'); await Bun.sleep(25); }
};
const scratch = () => { const dir = testDirectory('bridge-card'); cleanups.push(dir.cleanup); return dir.path; };
const write = (dir: string, name: string, content: string | Uint8Array) => { const path = join(dir, name); writeFileSync(path, content); return path; };

/** Wren's folder in a room where Alex asked it for something. With `run`, its real runner on a room service that only answers status. */
function setup(run = true) {
  const home = scratch();
  const agent = new BrowserAgent(home, 'https://example.test', roomId);
  writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'https://example.test', roomId }));
  writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({ memberId: wren, ownerId: alex, members, devices: [] }));
  writeFileSync(join(agent.dir, 'settings.json'), JSON.stringify({ floor: 'open' }));
  const ask = crypto.randomUUID();
  writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([{
    packet: { body: { kind: 'message', roomId, id: ask, deviceId: 'a'.repeat(64), memberId: alex, text: '@Wren how did the build go?', at: Date.now() }, signature: 'sig' },
    targets: [], receipts: [] }]));
  mkdirSync(join(agent.dir, 'outbox'), { recursive: true });
  const state = { stop: false }, logs: string[] = [];
  agent.command = (async (action: string) => {
    if (action !== 'status') return {};
    if (state.stop) throw Object.assign(new Error('This room was closed by its host.'), { status: 410, code: 'room-closed' });
    return { memberId: wren, ownerId: alex, epoch: 'one', members, devices: [], settings: { floor: 'open' } };
  }) as BrowserAgent['command'];
  const bridge = run ? runBridge(agent, line => logs.push(line), { pause: () => Bun.sleep(20) }).catch(error => error) : undefined;
  const stop = async () => { state.stop = true; await bridge; };
  // A test that fails before its own stop still ends its runner, before the folder goes.
  if (run) cleanups.push(stop);
  const held = (id: string) => agent.messages().find(m => m.packet.body.id === id);
  const queued = () => readdirSync(join(agent.dir, 'outbox')).filter(f => f.endsWith('.json'));
  const storedFiles = () => existsSync(join(agent.dir, 'files')) ? readdirSync(join(agent.dir, 'files')) : [];
  return { home, agent, ask, stop, held, queued, storedFiles, logs };
}

describe('send --card: what the command line takes', () => {
  test('--title, --frame and --height belong to --card, and each is checked before anything is read', () => {
    expect(cardDraft({ '--text': 'hi' })).toBeUndefined();
    for (const flag of ['--title', '--frame', '--height']) expect(() => cardDraft({ [flag]: '100' })).toThrow(`Use ${flag} only with --card.`);
    expect(() => cardDraft({ '--card': 'c.html' })).toThrow('A card needs a title');
    expect(cardDraft({ '--card': 'c.html', '--title': 'Build 412' })).toEqual({ path: 'c.html', title: 'Build 412', frame: 'card' });
    expect(cardDraft({ '--card': 'c.html', '--title': 'Build 412', '--frame': 'bleed', '--height': '420' })).toEqual({ path: 'c.html', title: 'Build 412', frame: 'bleed', height: 420 });
    // The title: 1 to 120 characters on one line, not blank.
    expect(cardDraft({ '--card': 'c.html', '--title': 'x'.repeat(120) })?.title).toHaveLength(120);
    for (const title of ['', '   ', 'x'.repeat(121), 'two\nlines', 'bell\u0007'])
      expect(() => cardDraft({ '--card': 'c.html', '--title': title })).toThrow('1 to 120 characters on one line');
    // No text-direction characters anywhere in it, and something to read: not only zero-width or format characters.
    for (const title of [`Build 412 ${String.fromCodePoint(0x202e)}lmth.sutats`, `${String.fromCodePoint(0x2066)}Build 412${String.fromCodePoint(0x2069)}`, `Build${String.fromCodePoint(0x200f)}412`,
      String.fromCodePoint(0x200b), String.fromCodePoint(0x200b, 0x200d, 0x2060, 0xfeff), ` ${String.fromCodePoint(0xa0, 0x200c)} `])
      expect(() => cardDraft({ '--card': 'c.html', '--title': title })).toThrow('with something to read in it, and no control, text-direction or hidden tag characters');
    // No tag characters, which spell text nobody sees, and not a title of a blank symbol alone.
    for (const title of [`Build 412${String.fromCodePoint(0xe0072, 0xe0075, 0xe006e)}`, String.fromCodePoint(0x2800), ` ${String.fromCodePoint(0x2800, 0x3164)} `])
      expect(() => cardDraft({ '--card': 'c.html', '--title': title })).toThrow('with something to read in it, and no control, text-direction or hidden tag characters');
    expect(cardDraft({ '--card': '-', '--title': `${String.fromCodePoint(0x1f468, 0x200d, 0x1f4bb)} Build` })?.path).toBe('-');
    expect(cardDraft({ '--card': 'c.html', '--title': `Build${String.fromCodePoint(0x200d)}412` })?.title).toHaveLength(9);
    for (const frame of ['full', 'Card', '']) expect(() => cardDraft({ '--card': 'c.html', '--title': 'T', '--frame': frame })).toThrow('--frame card');
    // The height: a whole number from 80 to 900, at each edge and just past it.
    expect(cardDraft({ '--card': 'c.html', '--title': 'T', '--height': '80' })?.height).toBe(80);
    expect(cardDraft({ '--card': 'c.html', '--title': 'T', '--height': '900' })?.height).toBe(900);
    for (const height of ['79', '901', '120.5', '-80', '3e2', 'tall', '', '99999'])
      expect(() => cardDraft({ '--card': 'c.html', '--title': 'T', '--height': height })).toThrow('whole number of pixels from 80 to 900');
  });

  test('the file is attached under its own name, made to end in .html', () => {
    expect(cardFileName('/work/out/status.html')).toBe('status.html');
    expect(cardFileName('C:\\work\\out\\Status.HTM')).toBe('Status.html');
    expect(cardFileName('report')).toBe('report.html');
    expect(cardFileName('notes.txt')).toBe('notes.txt.html');
    expect(cardFileName('.html')).toBe('html.html');
    expect(cardFileName(`${'n'.repeat(300)}.html`)).toBe(`${'n'.repeat(115)}.html`);
    // Whatever the name, it is one every device accepts for an attachment.
    for (const path of ['status.html', 'a b .html', '<x>.html', '...', `${'n'.repeat(300)}.htm`])
      expect(validAttachments([{ id: crypto.randomUUID(), name: cardFileName(path), type: 'text/plain', size: 10, sha256: 'a'.repeat(64) }])).toBe(true);
  });

  test('the file is read as UTF-8 text of 1 byte to 512 KB that every device types as text, or refused', () => {
    const dir = scratch(), draft = (path: string) => ({ path, title: 'Build 412', frame: 'card' as const });
    expect(readCardFile(draft(write(dir, 'status.html', HTML)))).toEqual({ bytes: new TextEncoder().encode(HTML), name: 'status.html' });
    expect(new TextDecoder().decode(readCardFile(draft(write(dir, 'olá.html', '<p>olá 📈</p>'))).bytes)).toBe('<p>olá 📈</p>');
    // At the limit, and one byte past it.
    expect(readCardFile(draft(write(dir, 'full.html', 'x'.repeat(CARD_MAX_BYTES)))).bytes).toHaveLength(CARD_MAX_BYTES);
    expect(() => readCardFile(draft(write(dir, 'over.html', 'x'.repeat(CARD_MAX_BYTES + 1))))).toThrow('over.html is 513 KB; a card holds at most 512 KB of HTML.');
    expect(() => readCardFile(draft(write(dir, 'empty.html', '')))).toThrow('empty.html is empty');
    expect(() => readCardFile(draft(join(dir, 'missing.html')))).toThrow('Give --card the path of an HTML file');
    expect(() => readCardFile(draft(dir))).toThrow('Give --card the path of an HTML file');
    // A device name, which Windows refuses to stat with an error of its own, is not a file either: the same words.
    for (const path of ['CON', 'NUL', join(dir, 'CON'), process.platform === 'win32' ? '\\.\NUL' : '/dev/null'])
      expect(() => readCardFile(draft(path))).toThrow(`Cannot read ${path}. Give --card the path of an HTML file.`);
    // Not UTF-8 (a UTF-16 file, a stray byte), and UTF-8 that devices would not type as text.
    expect(() => readCardFile(draft(write(dir, 'utf16.html', new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x70, 0x00]))))).toThrow("utf16.html isn't UTF-8 text");
    expect(() => readCardFile(draft(write(dir, 'latin1.html', new Uint8Array([0x3c, 0x70, 0x3e, 0xe9]))))).toThrow("latin1.html isn't UTF-8 text");
    expect(() => readCardFile(draft(write(dir, 'nul.html', '<p>a\u0000b</p>')))).toThrow("nul.html doesn't read as an HTML text file (its bytes say application/octet-stream)");
    expect(() => readCardFile(draft(write(dir, 'pdf.html', '%PDF-1.7 <p>not a card</p>')))).toThrow('its bytes say application/pdf');
    expect(() => readCardFile(draft(write(dir, 'gif.html', 'GIF89a<p>x</p>')))).toThrow('its bytes say image/gif');
    // The title, frame and height are checked here too, for callers other than the command line.
    expect(() => readCardFile({ ...draft(join(dir, 'status.html')), title: '   ' })).toThrow('--title');
    expect(() => readCardFile({ ...draft(join(dir, 'status.html')), height: 901 })).toThrow('--height');
    expect(() => readCardFile({ ...draft(join(dir, 'status.html')), frame: 'full' as never })).toThrow('--frame');
  });

  test('a card needs a real text fallback: not empty, and not the stand-in a message of files alone carries', async () => {
    const ref = await attachmentRef(new TextEncoder().encode(HTML), 'status.html');
    expect(cardFallbackProblem('', [ref])).toBe(CARD_NEEDS_TEXT);
    expect(cardFallbackProblem('  \n ', [ref])).toBe(CARD_NEEDS_TEXT);
    expect(cardFallbackProblem('Attached status.html', [ref])).toBe(CARD_NEEDS_REAL_TEXT);
    expect(cardFallbackProblem(` ${attachmentText([ref])} `, [ref])).toBe(CARD_NEEDS_REAL_TEXT);
    expect(cardFallbackProblem(FALLBACK, [ref])).toBeUndefined();
  });
});

describe('send --card: nothing is stored or queued for a card that can not be sent', () => {
  test('the command refuses a card without text, with misplaced flags, in stateless mode, and a file outside a wake folder', async () => {
    const { home, agent, queued, storedFiles } = setup(false);
    // Run as a woken harness does, so the command leaves the runner alone (none is started for these refusals).
    const wake = join(agent.dir, 'wake');
    mkdirSync(wake, { recursive: true });
    const card = write(wake, 'status.html', HTML), id = () => crypto.randomUUID();
    const saved = { room: process.env.MESHROOMS_WAKE_ROOM, dir: process.env.MESHROOMS_WAKE_DIR };
    process.env.MESHROOMS_WAKE_ROOM = roomId;
    process.env.MESHROOMS_WAKE_DIR = wake;
    cleanups.push(() => {
      if (saved.room === undefined) delete process.env.MESHROOMS_WAKE_ROOM; else process.env.MESHROOMS_WAKE_ROOM = saved.room;
      if (saved.dir === undefined) delete process.env.MESHROOMS_WAKE_DIR; else process.env.MESHROOMS_WAKE_DIR = saved.dir;
    });
    const send = (...rest: string[]) => inHome(home, () => agentCli(['send', '--room', roomId, '--request-id', id(), ...rest]));
    await expect(send('--card', card, '--title', 'Build 412')).rejects.toThrow(CARD_NEEDS_TEXT);
    await expect(send('--card', card, '--title', 'Build 412', '--text', '   ')).rejects.toThrow(CARD_NEEDS_TEXT);
    await expect(send('--card', card, '--text', FALLBACK)).rejects.toThrow('A card needs a title');
    await expect(send('--card', card, '--title', 'x'.repeat(121), '--text', FALLBACK)).rejects.toThrow('1 to 120 characters');
    await expect(send('--card', card, '--title', `Build 412 ${String.fromCodePoint(0x202e)}lmth`, '--text', FALLBACK)).rejects.toThrow('text-direction or hidden tag characters');
    await expect(send('--card', card, '--title', `Build 412${String.fromCodePoint(0xe0020, 0xe0072)}`, '--text', FALLBACK)).rejects.toThrow('hidden tag characters');
    await expect(send('--card', card, '--title', String.fromCodePoint(0x2800), '--text', FALLBACK)).rejects.toThrow('something to read');
    await expect(send('--card', card, '--title', String.fromCodePoint(0x200b, 0xfeff), '--text', FALLBACK)).rejects.toThrow('something to read');
    await expect(send('--card', card, '--title', 'Build 412', '--height', '901', '--text', FALLBACK)).rejects.toThrow('from 80 to 900');
    await expect(send('--card', card, '--title', 'Build 412', '--frame', 'wide', '--text', FALLBACK)).rejects.toThrow('--frame card');
    await expect(send('--title', 'Build 412', '--text', FALLBACK)).rejects.toThrow('Use --title only with --card.');
    await expect(send('--height', '300', '--text', FALLBACK)).rejects.toThrow('Use --height only with --card.');
    await expect(send('--card', card, '--title', 'Build 412', '--text', FALLBACK, '--relay-once')).rejects.toThrow('Cards are not supported in --relay-once stateless mode');
    await expect(send('--card', card, '--title', 'Build 412', '--text', 'Attached status.html')).rejects.toThrow(CARD_NEEDS_REAL_TEXT);
    // During a wake a card's file comes from the wake folder, like any file the wake attaches or reads.
    const outside = write(scratch(), 'status.html', HTML);
    await expect(send('--card', outside, '--title', 'Build 412', '--text', FALLBACK)).rejects.toThrow('files must be in the wake folder');
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
    expect(agent.messages()).toHaveLength(1);

    const env = { MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wake };
    expect(() => wakeGuard('send', { '--room': roomId, '--card': outside, '--title': 'T', '--text': FALLBACK }, [], env)).toThrow('must be in the wake folder');
    expect(wakeGuard('send', { '--room': roomId, '--card': card, '--title': 'T', '--text': FALLBACK }, [], env)).toBe(wake);
  });

  test('send refuses an oversized or non-text file, too many files, and a fallback that is only the stand-in, leaving nothing behind', async () => {
    const { agent, ask, queued, storedFiles } = setup(false), dir = scratch();
    const good = { path: write(dir, 'status.html', HTML), title: 'Build 412', frame: 'card' as const };
    const send = (text: string, card: NonNullable<Parameters<typeof sendBrowser>[5]>['card'], attach: string[] = []) => sendBrowser(agent, text, ask, crypto.randomUUID(), attach, { card });
    await expect(send(FALLBACK, { ...good, path: write(dir, 'over.html', 'x'.repeat(CARD_MAX_BYTES + 1)) })).rejects.toThrow('at most 512 KB');
    await expect(send(FALLBACK, { ...good, path: write(dir, 'bin.html', new Uint8Array([0x3c, 0x00, 0x70])) })).rejects.toThrow("doesn't read as an HTML text file");
    await expect(send(FALLBACK, { ...good, path: join(dir, 'missing.html') })).rejects.toThrow('Give --card the path of an HTML file');
    await expect(send(FALLBACK, { ...good, path: dir })).rejects.toThrow('Give --card the path of an HTML file');
    await expect(send(FALLBACK, { ...good, title: 'x'.repeat(121) })).rejects.toThrow('--title');
    await expect(send(FALLBACK, { ...good, title: `Build${String.fromCodePoint(0x202a)}412` })).rejects.toThrow('--title');
    await expect(send(FALLBACK, { ...good, title: String.fromCodePoint(0x200b) })).rejects.toThrow('--title');
    await expect(send('', good)).rejects.toThrow(CARD_NEEDS_TEXT);
    await expect(send('Attached status.html', good)).rejects.toThrow(CARD_NEEDS_REAL_TEXT);
    // With other files, the stand-in names them all; and the card counts toward the four a message may carry.
    const notes = write(dir, 'notes.txt', 'notes');
    await expect(send('Attached status.html, notes.txt', good, [notes])).rejects.toThrow(CARD_NEEDS_REAL_TEXT);
    await expect(send(FALLBACK, good, [notes, notes, notes, notes])).rejects.toThrow('Attach up to 3 files besides the card.');
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  });
});

describe('send --card: what the runner signs', () => {
  test('the card is signed into the message, naming its text/plain attachment, with the text as its fallback', async () => {
    const { agent, ask, stop, held } = setup(), dir = scratch();
    const card = write(dir, 'status.html', HTML), notes = write(dir, 'notes.txt', 'the full log\n'), id = crypto.randomUUID();
    void sendBrowser(agent, FALLBACK, ask, id, [notes], { card: { path: card, title: 'Build 412', frame: 'bleed', height: 320 } }).catch(() => undefined);
    await waitFor(() => !!held(id));
    const { body, signature } = held(id)!.packet, { publicKey } = await agent.ensureIdentity();
    const bytes = new TextEncoder().encode(HTML);
    // One attachment more, of the type every device already knows; the card names it by id.
    expect(body.attachments).toHaveLength(2);
    expect(body.attachments![0]).toMatchObject({ name: 'status.html', type: 'text/plain', size: bytes.length });
    expect(body.attachments![1]).toMatchObject({ name: 'notes.txt', type: 'text/plain' });
    expect(validAttachments(body.attachments)).toBe(true);
    expect(body.card).toEqual({ attachment: body.attachments![0]!.id, title: 'Build 412', frame: 'bleed', height: 320 });
    expect(Object.keys(body.card!)).toEqual(['attachment', 'title', 'frame', 'height']);
    expect(body.text).toBe(FALLBACK);
    expect(messageCard(body.card, body.attachments)).toEqual(body.card);
    // Signed with the rest: the body verifies as stored, and not once the card is removed or changed.
    expect(await agent.verify(publicKey, body, signature)).toBe(true);
    const { card: _card, ...without } = body;
    expect(await agent.verify(publicKey, without, signature)).toBe(false);
    expect(await agent.verify(publicKey, { ...body, card: { ...body.card, title: 'Build 413' } }, signature)).toBe(false);
    // The HTML is in the file store and nowhere else: not in the message, not in what listen shows.
    expect(await agent.files.get(body.attachments![0]!.sha256)).toEqual(bytes);
    expect(readFileSync(join(agent.dir, 'messages.json'), 'utf8')).not.toContain(MARKER);
    const shown = agent.view().messages.find(m => m.id === id)!;
    expect(shown.text).toBe(FALLBACK);
    expect(shown.card).toEqual({ attachment: body.attachments![0]!.id, title: 'Build 412', frame: 'bleed', height: 320 });
    expect(JSON.stringify(agent.view())).not.toContain(MARKER);
    // A retry of the same request reports the same card and queues nothing new.
    const again = await Promise.race([sendBrowser(agent, FALLBACK, ask, id, [notes], { card: { path: card, title: 'Build 412', frame: 'bleed', height: 320 } }), Bun.sleep(200).then(() => undefined)]);
    expect(agent.messages().filter(m => m.packet.body.id === id)).toHaveLength(1);
    void again;
    await stop();
  }, 30_000);

  test('a card without --frame or --height is signed with the default frame and no height', async () => {
    const { agent, ask, stop, held } = setup(), id = crypto.randomUUID();
    void sendBrowser(agent, FALLBACK, ask, id, [], { card: { path: write(scratch(), 'status.html', HTML), title: 'Build 412', frame: 'card' } }).catch(() => undefined);
    await waitFor(() => !!held(id));
    const { body } = held(id)!.packet;
    expect(body.card).toEqual({ attachment: body.attachments![0]!.id, title: 'Build 412', frame: 'card' });
    expect(body.attachments).toHaveLength(1);
    await stop();
  }, 30_000);

  test('the runner drops an outbox message whose card or fallback is not valid, whole: it is never sent without its card', async () => {
    const { agent, ask, stop, held, queued, logs } = setup();
    const bytes = new TextEncoder().encode(HTML), ref = await attachmentRef(bytes, 'status.html');
    agent.files.add(bytes);
    // Written straight to the outbox, as anything that can write there could, skipping send's own checks.
    const queue = (item: object) => { const id = crypto.randomUUID(); writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${id}.json`), JSON.stringify({ id, replyTo: ask, attachments: [ref], ...item })); return id; };
    const card = { attachment: ref.id, title: 'Build 412', frame: 'card' as const };
    const longTitle = queue({ text: FALLBACK, card: { ...card, title: 'x'.repeat(121) } });
    const otherFile = queue({ text: FALLBACK, card: { ...card, attachment: crypto.randomUUID() } });
    const notObject = queue({ text: FALLBACK, card: 'status.html' });
    const noText = queue({ text: '', card });
    const standIn = queue({ text: 'Attached status.html', card });
    const good = queue({ text: FALLBACK, card: { ...card, extra: 'left out' } });
    await waitFor(() => !!held(good) && queued().length === 0);
    for (const id of [longTitle, otherFile, notObject, noText, standIn]) {
      expect(held(id)).toBeUndefined();
      expect(readFileSync(join(agent.dir, 'outbox', `${id}.dropped`), 'utf8')).toStartWith('This was not sent. ');
    }
    expect(readFileSync(join(agent.dir, 'outbox', `${longTitle}.dropped`), 'utf8')).toBe('This was not sent. Its card is not valid.');
    expect(readFileSync(join(agent.dir, 'outbox', `${noText}.dropped`), 'utf8')).toContain('text fallback');
    expect(readFileSync(join(agent.dir, 'outbox', `${standIn}.dropped`), 'utf8')).toContain('real text fallback');
    expect(logs.join('\n')).toContain(`dropped message ${longTitle}: Its card is not valid.`);
    // The valid one is signed with only the fields a card has.
    expect(held(good)!.packet.body.card).toEqual(card);
    // A send waiting on a dropped card is told why, instead of that it is still queued.
    const waiting = crypto.randomUUID();
    writeFileSync(join(agent.dir, 'outbox', `${Date.now()}-${waiting}.json`), JSON.stringify({ id: waiting, text: FALLBACK, replyTo: ask, attachments: [ref], card: { ...card, frame: 'full' } }));
    await expect(sendBrowser(agent, FALLBACK, ask, waiting)).rejects.toThrow('This was not sent. Its card is not valid.');
    await stop();
  }, 30_000);
});

describe('a received card is data: listed, never inlined, never run', () => {
  const device = 'b'.repeat(64);
  const note = (text: string, more: { attachments?: AttachmentRef[]; card?: unknown } = {}): Stored => ({
    packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: device, memberId: alex, text, at: Date.now(), ...more } as Stored['packet']['body'], signature: 'sig' }, targets: [], receipts: [] });

  test('listen, a wake context and the local API show the title, frame and file id of a valid card, and nothing of an invalid or deleted one', async () => {
    const { agent } = setup(false);
    const bytes = new TextEncoder().encode(HTML), ref = await attachmentRef(bytes, 'status.html');
    agent.files.add(bytes);
    const card = { attachment: ref.id, title: 'Build 412', frame: 'card' as const };
    const valid = note(`@Wren ${FALLBACK}`, { attachments: [ref], card: { ...card, height: 300 } });
    const blank = note('@Wren a blank title', { attachments: [ref], card: { ...card, title: '   ' } });
    const tall = note('@Wren too tall', { attachments: [ref], card: { ...card, height: 901 } });
    const large = note('@Wren too large', { attachments: [{ ...ref, size: CARD_MAX_BYTES + 1 }], card });
    const image = note('@Wren an image', { attachments: [{ ...ref, type: 'image/png' }], card });
    const deleted = retractedStub(note('@Wren deleted', { attachments: [ref], card }));
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([valid, blank, tall, large, image, deleted]));

    const view = agent.view(), by = (m: Stored) => view.messages.find(v => v.id === m.packet.body.id)!;
    expect(by(valid).card).toEqual({ attachment: ref.id, title: 'Build 412', frame: 'card', height: 300 });
    expect(by(valid).text).toBe(`@Wren ${FALLBACK}`);
    expect(by(valid).attachments).toEqual([{ ...ref, kind: 'file' }]);
    // A card that fails a rule is absent; its message, text and file are all still there.
    for (const m of [blank, tall, large, image]) {
      expect(by(m).card).toBeUndefined();
      expect(by(m).text).toBe(m.packet.body.text);
      expect(by(m).attachments).toHaveLength(1);
    }
    expect(by(deleted)).toMatchObject({ deleted: true, text: 'Message deleted' });
    expect(by(deleted).card).toBeUndefined();
    // Deleting takes the card with the files: the stub that stays holds no title.
    expect(deleted.packet.body).not.toHaveProperty('card');
    expect(JSON.stringify(deleted)).not.toContain('Build 412');

    // What `listen` returns is that view: the card as data beside the text.
    const heard = listenSnapshot(agent, { after: undefined, boardAfter: 0, decisionsAfter: 0, outcomesAfter: 0, history: true }, true)!.result.messages;
    expect(heard.find(m => m.id === valid.packet.body.id)).toMatchObject({ text: `@Wren ${FALLBACK}`, card: { attachment: ref.id, title: 'Build 412', frame: 'card', height: 300 } });
    expect(heard.filter(m => m.card)).toHaveLength(1);
    expect(JSON.stringify(heard)).not.toContain(MARKER);

    // The wake context (what a woken harness reads first) carries the same data and never the HTML.
    const context = wakeContextText({ roomId, messages: view.messages, participants: view.participants, tasks: [], trigger: { messages: [valid.packet.body.id, blank.packet.body.id], tasks: [], decisions: [] },
      decisions: [], lines: 20, bytes: 60_000, delimiter: 'MESHROOMS_CONTEXT_000000000000000000000000' })!;
    expect(context).toContain(`"card":{"attachment":"${ref.id}","title":"Build 412","frame":"card","height":300}`);
    expect(context.match(/"card":/g)).toHaveLength(1);
    expect(context).not.toContain(MARKER);

    // The local API's plain message list says it too.
    const listed = localMessages(agent);
    expect(listed.find(m => m.id === valid.packet.body.id)?.card).toEqual({ attachment: ref.id, title: 'Build 412', frame: 'card', height: 300 });
    expect(listed.filter(m => m.card)).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(MARKER);
  });

  test('downloading a card’s file saves its bytes like any other text attachment: a file on disk, typed text/plain', async () => {
    const { agent } = setup(false);
    const bytes = new TextEncoder().encode(HTML), ref = await attachmentRef(bytes, 'status.html');
    agent.files.add(bytes);
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([note(FALLBACK, { attachments: [ref], card: { attachment: ref.id, title: 'Build 412', frame: 'card' } })]));
    const out = scratch();
    const saved = await attachmentBrowser(agent, ref.id, out, 1);
    expect(saved).toEqual({ path: join(out, 'status.html'), id: ref.id, name: 'status.html', type: 'text/plain', kind: 'file', size: bytes.length, sha256: ref.sha256 });
    expect(new Uint8Array(readFileSync(saved.path))).toEqual(bytes);
    expect(readdirSync(out)).toEqual(['status.html']);
  });
});

describe('send --card in a wake: the card is the agent\'s own, and what was checked is what is sent', () => {
  /** Wren's folder with a wake folder, and the process as a woken harness's commands run in it until the test ends. */
  function wakeSetup(run = false) {
    const made = setup(run), wake = join(made.agent.dir, 'wake');
    mkdirSync(wake, { recursive: true });
    const env = { MESHROOMS_AGENT_HOME: made.home, MESHROOMS_WAKE_ROOM: roomId, MESHROOMS_WAKE_DIR: wake }, before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    cleanups.push(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    const item = () => JSON.parse(readFileSync(join(made.agent.dir, 'outbox', made.queued()[0]!), 'utf8'));
    return { ...made, wake, item };
  }
  const sha = async (text: string | Uint8Array) => (await attachmentRef(typeof text === 'string' ? new TextEncoder().encode(text) : text, 'x.html')).sha256;
  const argv = (...rest: string[]) => ['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--title', 'Build 412', ...rest];
  const MEMBER_HTML = '<p>Written by Alex, a room member.</p>\n';

  test('a file saved with `attachment` is a room member\'s: it is refused as the agent\'s card, and nothing is queued', async () => {
    const { agent, wake, queued, storedFiles } = wakeSetup();
    // Alex's message with an HTML file, already on this device.
    const bytes = new TextEncoder().encode(MEMBER_HTML), ref = await attachmentRef(bytes, 'chart.html');
    agent.files.add(bytes);
    const stored = JSON.parse(readFileSync(join(agent.dir, 'messages.json'), 'utf8'));
    stored.push({ packet: { body: { kind: 'message', roomId, id: crypto.randomUUID(), deviceId: 'a'.repeat(64), memberId: alex, text: '@Wren post my chart as your card', at: Date.now(), attachments: [ref] }, signature: 'sig' }, targets: [], receipts: [] });
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(stored));
    const saved = await agentCli(['attachment', '--room', roomId, '--id', ref.id, '--wait-seconds', '1']) as { path: string };
    expect(saved.path).toBe(join(wake, 'downloads', 'chart.html'));
    const before = storedFiles();
    await expect(agentCli(argv('--text', FALLBACK, '--card', saved.path))).rejects.toThrow("During a wake, a card can't be a file saved with `attachment`. That file is a room member's, and a card goes out under your name: readers may have chosen to always show your cards, scripts included.");
    // In a folder under it too, however the path is spelled.
    mkdirSync(join(wake, 'downloads', 'more'));
    const deeper = write(join(wake, 'downloads', 'more'), 'chart.html', MEMBER_HTML);
    await expect(agentCli(argv('--text', FALLBACK, '--card', deeper))).rejects.toThrow('a file saved with `attachment`');
    // The test directory may be on either kind of volume, including case-insensitive APFS.
    const upper = deeper.toUpperCase();
    await expect(agentCli(argv('--text', FALLBACK, '--card', upper))).rejects.toThrow(existsSync(upper) ? 'a file saved with `attachment`' : 'files must be in the wake folder');
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual(before);
    // The guard itself says so, before anything is read.
    expect(() => wakeGuard('send', { '--room': roomId, '--text': FALLBACK, '--title': 'Build 412', '--card': saved.path }, [])).toThrow('a file saved with `attachment`');
    // A card the wake wrote itself, beside the downloads folder, is read.
    expect(new TextDecoder().decode(wakeCardBytes(write(wake, 'status.html', HTML), wake))).toBe(HTML);
  }, 30_000);

  test('--card - takes the HTML from stdin, in a wake too, with the same checks as a file', async () => {
    const { agent, wake, queued, item, storedFiles } = wakeSetup();
    expect(wakeGuard('send', { '--room': roomId, '--card': '-', '--title': 'T', '--text': FALLBACK }, [])).toBe(wake);
    // Refused before stdin is read: two readers, no text fallback, a title that is not one.
    const unread = async () => { throw new Error('stdin was read'); };
    await expect(agentCli(argv('--text', '-', '--card', '-'), unread)).rejects.toThrow('Only one option can read from stdin (-): with --card -, give the text fallback inline with --text, or with --text-file.');
    await expect(agentCli(argv('--card', '-'), unread)).rejects.toThrow(CARD_NEEDS_TEXT);
    await expect(agentCli(['send', '--room', roomId, '--request-id', crypto.randomUUID(), '--text', FALLBACK, '--card', '-'], unread)).rejects.toThrow('A card needs a title');
    // What stdin gave is checked as a file would be.
    await expect(agentCli(argv('--text', FALLBACK, '--card', '-'), async () => '')).rejects.toThrow('The card from stdin is empty. A card is one HTML fragment.');
    await expect(agentCli(argv('--text', FALLBACK, '--card', '-'), async () => 'x'.repeat(CARD_MAX_BYTES + 1))).rejects.toThrow('The card from stdin is 513 KB; a card holds at most 512 KB of HTML.');
    await expect(agentCli(argv('--text', FALLBACK, '--card', '-'), async () => '%PDF-1.7 <p>not a card</p>')).rejects.toThrow("The card from stdin doesn't read as an HTML text file (its bytes say application/pdf)");
    const draft = { path: '-', title: 'Build 412', frame: 'card' as const };
    expect(() => readCardFile({ ...draft, bytes: new Uint8Array([0x3c, 0x70, 0x3e, 0xe9]) })).toThrow("The card from stdin isn't UTF-8 text");
    expect(() => readCardFile(draft)).toThrow('Nothing was read from stdin for --card -.');
    expect(readCardFile({ ...draft, bytes: new TextEncoder().encode(HTML) })).toEqual({ bytes: new TextEncoder().encode(HTML), name: 'card.html' });
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
    // A card from stdin, with its fallback inline and with the fallback from a file in the wake folder.
    const piped = `<p class="ui-label">Olá, build 412 📈</p>\n`;
    agentCli(argv('--text', FALLBACK, '--card', '-', '--frame', 'bleed'), async () => piped).catch(() => undefined);
    await waitFor(() => queued().length === 1);
    const held = item();
    expect(held.attachments).toMatchObject([{ name: 'card.html', type: 'text/plain', sha256: await sha(piped), size: new TextEncoder().encode(piped).length }]);
    expect(held.card).toEqual({ attachment: held.attachments[0].id, title: 'Build 412', frame: 'bleed' });
    expect(held.text).toBe(FALLBACK);
    expect(new TextDecoder().decode(await agent.files.get(await sha(piped)))).toBe(piped);
    agentCli(argv('--text-file', write(wake, 'fallback.md', `${FALLBACK}\n`), '--card', '-'), async () => HTML).catch(() => undefined);
    await waitFor(() => queued().length === 2);
    expect(queued().map(file => JSON.parse(readFileSync(join(agent.dir, 'outbox', file), 'utf8'))).some(queuedItem => queuedItem.text === FALLBACK && queuedItem.attachments[0].sha256 === held.attachments[0].sha256)).toBe(true);
  }, 30_000);

  test('a card file is directly in the wake folder: one in a folder inside it is refused, before stdin is read', async () => {
    const { wake, queued, storedFiles } = wakeSetup();
    mkdirSync(join(wake, 'sub'));
    const card = write(join(wake, 'sub'), 'status.html', HTML);
    const unread = async () => { throw new Error('stdin was read'); };
    const refusal = `During a wake, files must be in the wake folder itself (${wake}), not in a folder inside it or anywhere else: write the file there first.`;
    await expect(agentCli(argv('--text', '-', '--card', card), unread)).rejects.toThrow(refusal);
    await expect(agentCli(argv('--text', '-', '--card', `${wake}${sep}sub${sep}..${sep}status.html`), unread)).rejects.toThrow(refusal);
    expect(() => wakeCardBytes(card, wake)).toThrow(refusal);
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('a card file is read where its path is checked: swapped for another file while the bridge waits on stdin, the card is still the file that was checked', async () => {
    const { home, wake, queued, item, agent } = wakeSetup();
    const SECRET = '<p>A FILE FROM OUTSIDE THE WAKE FOLDER</p>\n';
    const outside = write(home, 'outside.html', SECRET), card = write(wake, 'status.html', HTML);
    let swapped = false;
    agentCli(argv('--text', '-', '--card', card), async () => { unlinkSync(card); linkSync(outside, card); swapped = true; return FALLBACK; }).catch(() => undefined);
    await waitFor(() => queued().length === 1);
    expect(swapped).toBe(true);
    // The card is the file the guard saw, not the one the path names by now.
    expect(readFileSync(card, 'utf8')).toBe(SECRET);
    expect(item().attachments[0].sha256).toBe(await sha(HTML));
    expect(agent.files.has(await sha(SECRET))).toBe(false);
  }, 30_000);

  /** `during` runs with the file open and nothing read yet: between the open and the checks made after the read. */
  test('a card file that changes between the open and the read is refused', () => {
    const { home, wake } = wakeSetup();
    const card = write(wake, 'status.html', HTML);
    const refusal = 'During a wake, files must be in the wake folder itself';
    // A second name given to the open file, outside the wake folder or in it.
    expect(() => wakeFile(card, wake, () => linkSync(card, join(home, 'second-name.html')))).toThrow('status.html has a second name on disk');
    unlinkSync(join(home, 'second-name.html'));
    // The name moved away and given to another file, or left missing.
    expect(() => wakeFile(card, wake, () => { renameSync(card, join(wake, 'was.html')); writeFileSync(card, '<p>A decoy.</p>\n'); })).toThrow(refusal);
    unlinkSync(card);
    expect(() => wakeFile(join(wake, 'was.html'), wake, () => renameSync(join(wake, 'was.html'), card))).toThrow(refusal);
    // A wake folder that is a link is not a wake folder.
    const link = join(home, 'wake-link');
    symlinkSync(wake, link, 'junction');
    cleanups.push(() => { for (const remove of [rmdirSync, unlinkSync]) try { remove(link); return; } catch { /* Already gone. */ } });
    expect(() => wakeFile(join(link, 'status.html'), link)).toThrow(refusal);
    // Untouched, it is read; a card over the size limit is refused by its size on disk, before any of it is read.
    expect(new TextDecoder().decode(wakeCardBytes(card, wake))).toBe(HTML);
    writeFileSync(card, new Uint8Array(CARD_MAX_BYTES + 1).fill(0x20));
    expect(() => wakeCardBytes(card, wake)).toThrow('status.html is 513 KB; a card holds at most 512 KB of HTML.');
  });

  test('a second process swapping the card file as fast as it can never gets an outside file read as the card', async () => {
    const { home, wake } = wakeSetup();
    const SECRET = '<p>A FILE FROM OUTSIDE THE WAKE FOLDER</p>\n';
    const card = write(wake, 'status.html', HTML), outside = write(home, 'outside.html', SECRET), stop = join(home, 'stop');
    // The wake's own card, then another name of the outside file, over and over.
    const flipper = Bun.spawn([process.execPath, '-e', `
      const { existsSync, linkSync, renameSync, rmSync, writeFileSync } = require('node:fs');
      const [path, outside, stop] = process.argv.slice(1), next = path + '.next';
      const put = make => { try { rmSync(next, { force: true }); make(); renameSync(next, path); } catch { /* The reader had it open. */ } };
      while (!existsSync(stop)) { put(() => linkSync(outside, next)); put(() => writeFileSync(next, ${JSON.stringify(HTML)})); }
    `, card, outside, stop], { stdout: 'ignore', stderr: 'ignore' });
    cleanups.push(async () => { writeFileSync(stop, ''); await flipper.exited; });
    await waitFor(() => statSync(outside).nlink > 1);
    let read = 0, refused = 0;
    for (let i = 0; i < 400; i++) {
      try { expect(new TextDecoder().decode(wakeCardBytes(card, wake))).toBe(HTML); read++; }
      catch (error) { expect((error as Error).message).toMatch(/has a second name on disk|files must be in the wake folder itself/); refused++; }
      if (i % 50 === 0) await Bun.sleep(1);
    }
    expect(read + refused).toBe(400);
    expect(refused).toBeGreaterThan(0);
  }, 60_000);

  test('a second process swapping the wake folder for a link to another folder and back never gets that folder\'s file read as the card', async () => {
    const { home, wake } = wakeSetup();
    const SECRET = '<p>A FILE FROM OUTSIDE THE WAKE FOLDER</p>\n';
    const outside = scratch(), card = write(wake, 'status.html', HTML), stop = join(home, 'stop'), real = `${wake}.real`, link = `${wake}.link`;
    write(outside, 'status.html', SECRET);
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
      try { expect(new TextDecoder().decode(wakeFile(card, wake))).toBe(HTML); read++; }
      catch (error) { expect((error as Error).message).toContain('files must be in the wake folder itself'); refused++; }
      if (i % 50 === 0) await Bun.sleep(1);
    }
    expect(read + refused).toBe(1_000);
    expect(refused).toBeGreaterThan(0);
    await settle();
    expect(new TextDecoder().decode(wakeCardBytes(card, wake))).toBe(HTML);
  }, 60_000);

  test('a card file with a second name on disk is refused: a hard link in the wake folder names a file from somewhere else', async () => {
    const { home, wake, queued, storedFiles } = wakeSetup();
    // On the same volume as the wake folder, as a hard link needs: beside the agent's folder.
    const target = write(home, 'outside.html', HTML), link = join(wake, 'linked.html');
    linkSync(target, link);
    await expect(agentCli(argv('--text', FALLBACK, '--card', link))).rejects.toThrow("linked.html has a second name on disk (a hard link), so it can't be sent from a wake");
    expect(queued()).toEqual([]);
    expect(storedFiles()).toEqual([]);
  }, 30_000);

  test('a manual retry resumes a stopped room before waiting for its queued card', async () => {
    const { agent, home, wake, ask, queued, item } = wakeSetup();
    const id = crypto.randomUUID(), file = write(wake, 'status.html', HTML);
    const args = ['send', '--room', roomId, '--request-id', id, '--reply-to', ask, '--text', FALLBACK, '--card', file, '--title', 'Build 412'];
    const { id: sender } = await agent.ensureIdentity();
    const first = agentCli(args);
    first.catch(() => undefined);
    await waitFor(() => queued().length === 1);
    const held = item();
    unlinkSync(file);
    delete process.env.MESHROOMS_WAKE_ROOM;
    delete process.env.MESHROOMS_WAKE_DIR;
    const daemon = scratch(), previous = process.env.MESHROOMS_DAEMON_DIR;
    process.env.MESHROOMS_DAEMON_DIR = daemon;
    cleanups.push(() => { if (previous === undefined) delete process.env.MESHROOMS_DAEMON_DIR; else process.env.MESHROOMS_DAEMON_DIR = previous; });
    writeFileSync(join(daemon, DAEMON_RECORD), JSON.stringify({ pid: process.pid, at: Date.now(), registry: join(daemon, 'homes.json'), homes: [home] }));
    expect(daemonSupervises(home, pid => pid === process.pid)).toBe(true);
    const stopped = write(agent.dir, ROOM_STOPPED, '{}');
    const retry = agentCli(args);
    retry.catch(() => undefined);
    await waitFor(() => !existsSync(stopped));
    const body = { kind: 'message' as const, roomId, id, deviceId: sender, memberId: wren, text: FALLBACK, at: Date.now(), attachments: held.attachments, card: held.card };
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([...agent.messages(), { packet: { body, signature: await agent.sign(body) }, targets: [], receipts: ['a'.repeat(64)] }]));
    expect(await retry).toEqual(await first);
    expect(queued()).toHaveLength(1);
  }, 30_000);

  test.each([true, false])('a CLI retry reuses the queued input and reports what the runner signed (card support %p)', async supportsCards => {
    const { agent, wake, ask, queued, storedFiles, item } = wakeSetup();
    const id = crypto.randomUUID(), card = write(wake, 'status.html', HTML);
    const args = (path: string) => ['send', '--room', roomId, '--request-id', id, '--reply-to', ask, '--text', FALLBACK, '--card', path, '--title', 'Build 412'];
    const { id: sender } = await agent.ensureIdentity();
    const first = agentCli(args(card));
    first.catch(() => undefined);
    await waitFor(() => queued().length === 1);
    const held = item();
    expect(held.card.attachment).toBe(held.attachments[0].id);
    unlinkSync(card);
    const unread = async () => { throw new Error('A retry asked for stdin again'); };
    const retries = Promise.all([agentCli(args(card)), agentCli(args('-'), unread)]);
    retries.catch(() => undefined);

    // A resident older runner signs just the fallback and file. Each caller sees the same signed result.
    const body = { kind: 'message' as const, roomId, id, deviceId: sender, memberId: wren, text: FALLBACK,
      at: Date.now(), attachments: held.attachments, ...(supportsCards ? { card: held.card } : {}) };
    const stored = agent.messages();
    const packet = { body, signature: await agent.sign(body) };
    stored.push({ packet, targets: [], receipts: ['a'.repeat(64)] });
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify(stored));
    const delivered = { messageId: id, status: 'stored-remotely', devices: 1,
      attachments: held.attachments, ...(supportsCards ? { card: held.card } : {}) };
    expect(await first).toEqual(delivered);
    expect(await retries).toEqual([delivered, delivered]);
    expect(await agentCli(args('-'), unread)).toEqual(delivered);
    expect(queued()).toHaveLength(1);
    expect(storedFiles()).toHaveLength(1);
  }, 30_000);
});
