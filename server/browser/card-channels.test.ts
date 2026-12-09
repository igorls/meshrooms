/** Agent cards across real channels (#407): from one bridge to another, and what a runner does with a card it is sent. */
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserAgent, attachmentBrowser, runBridge, sendBrowser } from '../browser-agent';
import { initPerson, joinRoom, personAgent, personRoomStatus } from '../person';
import { hostedRoom, folders, until, noRunner, quiet, runnerAndPeers, usePersonSandbox } from '../person-test-kit';
import { messageCard } from '../../src/browser/card';
import { attachmentRef } from '../../src/browser/files';

usePersonSandbox();

/** The marker is what must never show up outside the attachment itself. */
const MARKER = 'CARD-HTML-MARKER-51c9';
const HTML = `<div class="ui-card"><p class="ui-label">Build 412</p><p class="ui-kpi">318</p><script>document.title = '${MARKER}'</script></div>\n`;
const FALLBACK = 'Build 412 passed: 318 tests, 0 failures.';
const publicKeyOf = (agent: BrowserAgent, device: string): string =>
  JSON.parse(readFileSync(join(agent.dir, 'members.json'), 'utf8')).devices.find((d: { id: string }) => d.id === device).publicKey;

test('a card sent by one bridge reaches another as it was signed: listed as data there, its file fetched like any attachment', async () => {
  const room = await hostedRoom();
  const person = async (name: string) => {
    const { home, dir } = folders(), { deviceId } = await initPerson(home);
    await joinRoom({ url: room.url, kind: 'person', name, label: 'Meshrooms app' }, noRunner, home);
    return { deviceId, dir, agent: personAgent(room.roomId, home) };
  };
  const robin = await person('Robin'), sam = await person('Sam');
  // Two runners at a real runner's pace or near it: faster than this, the room service rate-limits them.
  const run = (agent: BrowserAgent) => runBridge(agent, quiet, { pause: () => Bun.sleep(250) }).catch(error => error);
  const robinRuns = run(robin.agent), samRuns = run(sam.agent);
  for (const { id } of (await room.host.status(room.roomId)).requests!) await room.host.send('decide', room.roomId, { requestId: id, admit: true });
  const linked = (from: typeof robin, to: typeof robin) => personRoomStatus(from.agent)?.connected.includes(to.deviceId);
  await until(() => linked(robin, sam) && linked(sam, robin), 40_000);

  const file = join(robin.dir, 'status.html'), id = crypto.randomUUID(), bytes = new TextEncoder().encode(HTML);
  writeFileSync(file, HTML);
  const sent = await sendBrowser(robin.agent, FALLBACK, undefined, id, [], { card: { path: file, title: 'Build 412', frame: 'bleed', height: 320 } });
  expect((sent as { card?: unknown }).card).toMatchObject({ title: 'Build 412', frame: 'bleed', height: 320 });
  const held = (agent: BrowserAgent) => agent.messages().find(m => m.packet.body.id === id);
  await until(() => held(sam.agent));

  // What Sam's bridge holds is what Robin's signed, byte for byte, so it verifies there and when served on.
  const mine = held(robin.agent)!.packet, theirs = held(sam.agent)!.packet;
  expect(JSON.stringify(theirs)).toBe(JSON.stringify(mine));
  expect(theirs.body.attachments).toHaveLength(1);
  const ref = theirs.body.attachments![0]!;
  expect(ref).toMatchObject({ name: 'status.html', type: 'text/plain', size: bytes.length });
  expect(theirs.body.card).toEqual({ attachment: ref.id, title: 'Build 412', frame: 'bleed', height: 320 });
  expect(await sam.agent.verify(publicKeyOf(sam.agent, robin.deviceId), theirs.body, theirs.signature)).toBe(true);

  // Listed as data beside the text; the HTML is in no message and no view.
  const shown = sam.agent.view().messages.find(m => m.id === id)!;
  expect(shown.text).toBe(FALLBACK);
  expect(shown.card).toEqual({ attachment: ref.id, title: 'Build 412', frame: 'bleed', height: 320 });
  expect(JSON.stringify(sam.agent.view())).not.toContain(MARKER);
  expect(readFileSync(join(sam.agent.dir, 'messages.json'), 'utf8')).not.toContain(MARKER);

  // The file comes over the channel on request, as any text attachment does, and is saved as a file.
  const out = join(sam.dir, 'saved');
  mkdirSync(out);
  const saved = await attachmentBrowser(sam.agent, ref.id, out, 60);
  expect(saved).toMatchObject({ path: join(out, 'status.html'), id: ref.id, name: 'status.html', type: 'text/plain', kind: 'file', size: bytes.length });
  expect(new Uint8Array(readFileSync(saved.path))).toEqual(bytes);
  expect(readdirSync(out)).toEqual(['status.html']);

  await room.host.send('close', room.roomId);
  expect((await robinRuns as { status?: number }).status).toBe(410);
  expect((await samRuns as { status?: number }).status).toBe(410);
}, 120_000);

test('a runner keeps a card it is sent exactly as signed, refuses one added, stripped or altered on the way, and serves it on unchanged', async () => {
  const { sam, peers: [robin, wren], held, onDisk, finish } = await runnerAndPeers(['Robin', 'Wren']);
  const ref = await attachmentRef(new TextEncoder().encode(HTML), 'status.html');
  const card = { attachment: ref.id, title: 'Build 412', frame: 'card' as const };
  const signedCard = async <T extends object>(text: string, more: T) => robin!.sign({ ...(await robin!.say(text, [ref])).body, ...more });
  const storedAs = (packet: { body: { id: string } }) => JSON.stringify(held(packet.body.id)?.packet);

  // Correctly signed: stored as sent, and listed as data.
  const good = await signedCard(FALLBACK, { card: { ...card, height: 300 } });
  robin!.send(good);
  await until(() => held(good.body.id));
  expect(storedAs(good)).toBe(JSON.stringify(good));
  expect(sam.view().messages.find(m => m.id === good.body.id)?.card).toEqual({ ...card, height: 300 });

  // Changed after signing, as a service or a relaying device could try: a card added to a plain message, a card
  // stripped from one, and a card whose title, frame, height or file was altered. None is stored.
  const plain = await robin!.say('a plain message with a file', [ref]);
  const carded = await signedCard('a message with a card', { card });
  const { card: _card, ...stripped } = carded.body;
  const altered = [
    { ...plain, body: { ...plain.body, card } },
    { ...carded, body: stripped },
    { ...carded, body: { ...carded.body, card: { ...card, title: 'Build 413' } } },
    { ...carded, body: { ...carded.body, card: { ...card, frame: 'bleed' } } },
    { ...carded, body: { ...carded.body, card: { ...card, height: 900 } } },
    { ...carded, body: { ...carded.body, card: { ...card, attachment: crypto.randomUUID() } } },
  ];
  for (const packet of altered) robin!.send(packet);
  // Packets are handled in order, so once this one is stored all before it were refused.
  const marker = await robin!.say('after those');
  robin!.send(marker);
  await until(() => held(marker.body.id));
  expect(held(plain.body.id)).toBeUndefined();
  expect(held(carded.body.id)).toBeUndefined();
  expect(onDisk()).not.toContain('Build 413');
  // The same two, unaltered, are accepted: it was the change that was refused.
  robin!.send(plain); robin!.send(carded);
  await until(() => held(plain.body.id) && held(carded.body.id));
  expect(held(plain.body.id)!.packet.body).not.toHaveProperty('card');
  expect(storedAs(carded)).toBe(JSON.stringify(carded));

  // A card that breaks a rule, correctly signed: the message is kept whole, exactly as signed, and lists no card.
  const invalid = await Promise.all([
    signedCard('a title too long', { card: { ...card, title: 'x'.repeat(121) } }),
    signedCard('a blank title', { card: { ...card, title: '   ' } }),
    signedCard('too tall', { card: { ...card, height: 901 } }),
    signedCard('an unknown frame', { card: { ...card, frame: 'full' } }),
    signedCard('names no file of its own', { card: { ...card, attachment: crypto.randomUUID() } }),
    signedCard('not an object', { card: 'status.html' }),
  ]);
  for (const packet of invalid) robin!.send(packet);
  await until(() => invalid.every(packet => held(packet.body.id)));
  const robinKey = publicKeyOf(sam, robin!.id);
  for (const packet of invalid) {
    expect(storedAs(packet)).toBe(JSON.stringify(packet));
    const stored = held(packet.body.id)!.packet;
    expect(await sam.verify(robinKey, stored.body, stored.signature)).toBe(true);
    const listed = sam.view().messages.find(m => m.id === packet.body.id)!;
    expect(listed.card).toBeUndefined();
    expect(listed.text).toBe(packet.body.text);
    expect(listed.attachments).toHaveLength(1);
    expect(messageCard(stored.body.card, stored.body.attachments)).toBeUndefined();
  }

  // Served on to a device that has none of it, every one arrives as its author signed it, card field and all.
  wren!.send({ kind: 'history-have', roomId: good.body.roomId, vector: {} });
  const all = [good, plain, carded, ...invalid];
  const served = () => wren!.heard.filter(p => p?.kind === 'history').flatMap(p => p.entries as { body: { id: string }; signature: string }[]);
  await until(() => all.every(packet => served().some(entry => entry.body.id === packet.body.id)));
  for (const packet of all) {
    const entry = served().find(e => e.body.id === packet.body.id)!;
    expect(JSON.stringify(entry)).toBe(JSON.stringify(packet));
    expect(await sam.verify(robinKey, entry.body, entry.signature)).toBe(true);
  }
  expect(JSON.stringify(wren!.heard)).not.toContain(MARKER);
  await finish();
}, 120_000);
