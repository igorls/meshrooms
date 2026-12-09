/** Real channels to a person runner: a retraction during a file transfer, a retried deleted message, and what live channels drop. */
import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deviceId } from '../src/browser/protocol';
import { attachmentRef } from '../src/browser/files';
import { until, runnerAndPeers, usePersonSandbox } from './person-test-kit';

usePersonSandbox();

test('a retraction during a file transfer stops it, and what arrives afterwards is not kept', async () => {
  // Passes far apart, so it is the retraction itself that stops the transfer and not the next pass tidying up.
  const { sam, peers: [robin], held, onDisk, finish } = await runnerAndPeers(['Robin'], 2_000);
  const bytes = Uint8Array.from({ length: 2_000 }, (_, i) => (i * 31) & 0xff), ref = await attachmentRef(bytes, 'secret.bin'), sha = ref.sha256;
  const message = await robin!.say('Look at this', [ref]), id = message.body.id;
  const chunk = (from: number, to: number) => ({ kind: 'file-chunk', roomId: sam.roomId, sha256: sha, offset: from, data: Buffer.from(bytes.subarray(from, to)).toString('base64') });
  robin!.send({ kind: 'files', roomId: sam.roomId, version: 1 });
  robin!.send(message);
  await until(() => held(id));
  writeFileSync(join(sam.dir, 'wants', sha), '');
  await until(() => robin!.heard.some(p => p.kind === 'file-want' && p.sha256 === sha));
  robin!.send(chunk(0, 1_000));
  robin!.send(await robin!.retract(id));
  await until(() => held(id)?.retracted);
  robin!.send(chunk(1_000, 2_000));
  robin!.send({ kind: 'file-done', roomId: sam.roomId, sha256: sha, size: bytes.length });
  await Bun.sleep(500);
  expect(existsSync(sam.files.path(sha))).toBe(false);
  expect(existsSync(join(sam.dir, 'wants', sha))).toBe(false);
  expect(onDisk()).not.toContain(sha);
  await finish();
}, 90_000);

test('a sender still retrying a deleted message gets its receipt and the content stays gone', async () => {
  const { peers: [robin], held, onDisk, finish } = await runnerAndPeers(['Robin']);
  const message = await robin!.say('the secret'), id = message.body.id;
  const receipts = () => robin!.heard.filter(p => p.body?.kind === 'receipt' && p.body.id === id).length;
  robin!.send(message);
  await until(() => held(id) && receipts() === 1);
  robin!.send(await robin!.retract(id));
  await until(() => held(id)?.retracted);
  robin!.send(message);
  await until(() => receipts() === 2);
  expect(held(id)).toMatchObject({ retracted: true, packet: { body: { text: '' } } });
  expect(onDisk()).not.toContain('the secret');
  await finish();
}, 90_000);

test('on live channels: drops out-of-range message time, oversized sync envelopes and spoofed live ops, hides retracted reactions, and trims outbox text', async () => {
  const { sam, peers: [robin, wren], held, finish } = await runnerAndPeers(['Robin', 'Wren'], 50);
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const ref = await attachmentRef(bytes, 'pic.png');
  sam.files.add(bytes);
  // whitespace-only outbox text with attachment must fall back to attachmentText (trimmed), not whitespace.
  const outId = crypto.randomUUID();
  writeFileSync(join(sam.dir, 'outbox', `${Date.now()}-${outId}.json`), JSON.stringify({ id: outId, text: '   ', attachments: [ref] }));
  await until(() => held(outId));
  expect(held(outId)!.packet.body.text).toBe('Attached pic.png');

  // signed messages with at > MAX_TIME or at < 0 are rejected (neither stored nor confirmed).
  const badAtId = crypto.randomUUID(), negAtId = crypto.randomUUID();
  robin!.send(await robin!.sign({ kind: 'message', roomId: sam.roomId, id: badAtId, deviceId: robin!.id, memberId: robin!.memberId, text: 'future', at: 9_007_199_254_740_991 }));
  robin!.send(await robin!.sign({ kind: 'message', roomId: sam.roomId, id: negAtId, deviceId: robin!.id, memberId: robin!.memberId, text: 'negative', at: -1 }));

  // Retract a message, then send a genuinely signed reaction targeting the retracted stub.
  const retractMsg = await robin!.say('soon retracted');
  robin!.send(retractMsg);
  await until(() => held(retractMsg.body.id));
  robin!.send(await robin!.retract(retractMsg.body.id));
  await until(() => held(retractMsg.body.id)?.retracted);
  robin!.send(await robin!.sign({ kind: 'reaction', roomId: sam.roomId, id: crypto.randomUUID(), deviceId: robin!.id, memberId: robin!.memberId, messageId: retractMsg.body.id, emoji: '👍', revision: 1, at: Date.now() }));

  // live single-op task signed by Wren cannot be sent directly over Robin's channel (deviceId !== sender).
  const taskId = crypto.randomUUID(), taskOpId = crypto.randomUUID();
  const wrenTask = await wren!.sign({ kind: 'task', roomId: sam.roomId, id: taskOpId, taskId, deviceId: wren!.id, memberId: wren!.memberId, at: Date.now(), revision: 1, title: 'Spoofed live', notes: '', status: 'todo', assigneeId: null });
  robin!.send(wrenTask);

  // oversized sync envelope (> 500 ops) is rejected cleanly even when it carries a valid op.
  const hugeEnvelope = { kind: 'board', roomId: sam.roomId, ops: [wrenTask, ...Array.from({ length: 500 }, () => ({}))] };
  robin!.send(hugeEnvelope);

  const goodMsg = await robin!.say('valid marker');
  robin!.send(goodMsg);
  await until(() => held(goodMsg.body.id));
  // Peers retain the signed reaction for synchronization. The deleted message has no reaction chips.
  await until(() => sam.reactionOps().some(op => op.body.messageId === retractMsg.body.id));
  expect(sam.reactionChips()).toEqual([]);
  expect(sam.taskOps()).toEqual([]);
  expect(held(badAtId)).toBeUndefined();
  expect(held(negAtId)).toBeUndefined();
  await finish();
}, 90_000);
