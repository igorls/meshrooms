/**
 * A message id a second member signs under, across real channels to a real runner: which file `attachment` gives for
 * it. A message id is whatever its sender wrote, so a member can sign a message of its own under another member's id
 * and attachment id, with another file, and send it live or serve it as history.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { attachmentBrowser, listenSnapshot, type BrowserAgent } from './browser-agent';
import { attachmentRef } from '../src/browser/files';
import { folders, runnerAndPeers, until, usePersonSandbox } from './person-test-kit';

usePersonSandbox();

const bytes = (text: string) => new TextEncoder().encode(text);
const REPORT = 'The report Robin sent.\n', PLANTED = 'Another file, under the same ids.\n';
/** What a listen from the start shows for one message id: who wrote each entry, and how listen says to name it. */
const shown = (sam: BrowserAgent, id: string, names: Record<string, string>) => listenSnapshot(sam, { after: undefined, boardAfter: 0, decisionsAfter: 0, outcomesAfter: 0, history: true }, true)!
  .result.messages.filter(m => m.id === id).map(m => ({ author: names[m.authorId], colliding: !!m.collidingCopy, deleted: !!m.deleted, messageKey: m.messageKey }));
const outFolder = () => { const out = join(folders().dir, 'out'); mkdirSync(out, { recursive: true }); return out; };

test('a copy of a message id that reaches the runner first, as history, does not own the id: the id alone is refused and each copy is named by its device', async () => {
  const { sam, peers: [robin, wren], finish } = await runnerAndPeers(['Robin', 'Wren']);
  const names = { [String(robin.memberId)]: 'Robin', [String(wren.memberId)]: 'Wren' };
  const ref = await attachmentRef(bytes(REPORT), 'report.txt'), planted = { ...await attachmentRef(bytes(PLANTED), 'report.txt'), id: ref.id };
  const robins = await robin.say('@Sam the report', [ref]);
  // Wren signs its own message under Robin's message id and attachment id, and serves it as history before Robin's arrives.
  const wrens = await wren.sign({ ...(await wren.say('@Sam the report', [planted])).body, id: robins.body.id });
  wren.send({ kind: 'history', roomId: robins.body.roomId, entries: [wrens], done: true });
  await until(() => sam.messages().some(m => m.packet.body.deviceId === wren.id && m.packet.body.id === robins.body.id));
  robin.send(robins);
  await until(() => sam.messages().filter(m => m.packet.body.id === robins.body.id).length === 2);
  sam.files.add(bytes(REPORT)); sam.files.add(bytes(PLANTED));
  const id = robins.body.id, robinsKey = `${robin.id}:${id}`, wrensKey = `${wren.id}:${id}`;
  // Wren's arrived first, so it is the one shown under the id; both entries say how to name them alone.
  expect(shown(sam, id, names)).toEqual([{ author: 'Wren', colliding: false, deleted: false, messageKey: wrensKey }, { author: 'Robin', colliding: true, deleted: false, messageKey: robinsKey }]);
  const out = outFolder();
  // The ids as they stand on Robin's entry: refused, with both copies named, and nothing saved.
  const error = await attachmentBrowser(sam, ref.id, out, 1, id).catch(e => e);
  expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
  expect(error.message).toContain(`the messageKey listen shows on each: ${wrensKey}, ${robinsKey}.`);
  expect(readdirSync(out)).toEqual([]);
  // Robin's entry by its messageKey is Robin's file, and Wren's is Wren's.
  expect(readFileSync((await attachmentBrowser(sam, ref.id, out, 1, robinsKey)).path, 'utf8')).toBe(REPORT);
  expect(readFileSync((await attachmentBrowser(sam, ref.id, out, 1, wrensKey)).path, 'utf8')).toBe(PLANTED);
  await finish();
}, 120_000);

test('a copy that arrives first with the same file under another name and type does not rename it: the id alone is refused, and the sender\'s entry keeps its own name and type', async () => {
  const { sam, peers: [robin, wren], finish } = await runnerAndPeers(['Robin', 'Wren']);
  const ref = await attachmentRef(bytes(REPORT), 'report.txt'), renamed = { ...ref, name: 'report.pdf', type: 'application/pdf' };
  const robins = await robin.say('@Sam the report', [ref]);
  const wrens = await wren.sign({ ...(await wren.say('@Sam the report', [renamed])).body, id: robins.body.id });
  wren.send({ kind: 'history', roomId: robins.body.roomId, entries: [wrens], done: true });
  await until(() => sam.messages().some(m => m.packet.body.deviceId === wren.id && m.packet.body.id === robins.body.id));
  robin.send(robins);
  await until(() => sam.messages().filter(m => m.packet.body.id === robins.body.id).length === 2);
  sam.files.add(bytes(REPORT));
  const id = robins.body.id, robinsKey = `${robin.id}:${id}`, wrensKey = `${wren.id}:${id}`, out = outFolder();
  const error = await attachmentBrowser(sam, ref.id, out, 1, id).catch(e => e);
  expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
  expect(error.message).toContain(`the messageKey listen shows on each: ${wrensKey}, ${robinsKey}.`);
  expect(readdirSync(out)).toEqual([]);
  expect(await attachmentBrowser(sam, ref.id, out, 1, robinsKey)).toMatchObject({ name: 'report.txt', type: ref.type, sha256: ref.sha256 });
  expect(await attachmentBrowser(sam, ref.id, out, 1, wrensKey)).toMatchObject({ name: 'report.pdf', type: 'application/pdf', sha256: ref.sha256 });
  await finish();
}, 120_000);

test('once a message is deleted, its id does not give the file of a copy another member signed under it', async () => {
  const { sam, peers: [robin, wren], finish } = await runnerAndPeers(['Robin', 'Wren']);
  const names = { [String(robin.memberId)]: 'Robin', [String(wren.memberId)]: 'Wren' };
  const ref = await attachmentRef(bytes(REPORT), 'report.txt'), planted = { ...await attachmentRef(bytes(PLANTED), 'report.txt'), id: ref.id };
  const robins = await robin.say('@Sam the report', [ref]);
  robin.send(robins);
  await until(() => sam.messages().some(m => m.packet.body.id === robins.body.id));
  sam.files.add(bytes(REPORT)); sam.files.add(bytes(PLANTED));
  const id = robins.body.id, robinsKey = `${robin.id}:${id}`, wrensKey = `${wren.id}:${id}`, out = outFolder();
  // Alone under its id, the message needs no more than the id.
  expect(shown(sam, id, names)).toEqual([{ author: 'Robin', colliding: false, deleted: false, messageKey: undefined }]);
  expect(readFileSync((await attachmentBrowser(sam, ref.id, out, 1, id)).path, 'utf8')).toBe(REPORT);
  // Wren's copy arrives later, live.
  wren.send(await wren.sign({ ...(await wren.say('notes', [planted])).body, id }));
  await until(() => sam.messages().filter(m => m.packet.body.id === id).length === 2);
  await expect(attachmentBrowser(sam, ref.id, out, 1, id)).rejects.toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
  // Robin deletes the message: the only copy left that shows a file is Wren's.
  robin.send(await robin.retract(id));
  await until(() => shown(sam, id, names).some(m => m.deleted));
  expect(shown(sam, id, names)).toEqual([{ author: 'Robin', colliding: false, deleted: true, messageKey: robinsKey }, { author: 'Wren', colliding: true, deleted: false, messageKey: wrensKey }]);
  const before = readdirSync(out);
  const error = await attachmentBrowser(sam, ref.id, out, 1, id).catch(e => e);
  expect(error).toMatchObject({ code: 'ATTACHMENT_ID_AMBIGUOUS' });
  // Robin's copy is still named, as deleted: the harness is not pointed at the other one as if it were the only one.
  expect(error.message).toContain(`the messageKey listen shows on each: ${robinsKey} (deleted), ${wrensKey}.`);
  await expect(attachmentBrowser(sam, ref.id, out, 1, robinsKey)).rejects.toThrow('That message has no such attachment, or it is not in this room any more.');
  expect(readdirSync(out)).toEqual(before);
  // Wren's copy is Wren's message, for whoever asks for it as that.
  expect(readFileSync((await attachmentBrowser(sam, ref.id, out, 1, wrensKey)).path, 'utf8')).toBe(PLANTED);
  await finish();
}, 120_000);
