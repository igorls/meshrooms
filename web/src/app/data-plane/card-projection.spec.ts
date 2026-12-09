import { describe, expect, it } from 'vitest';
import { CARD_MAX_BYTES } from '@domain/browser/card';
import type { AttachmentRef } from '@domain/browser/files';
import type { SavedMessage } from '@domain/browser/peers';
import { retractedStub } from '@domain/browser/retractions';
import { DEFAULT_TIMELINE_VIEW, makeRoomStatus, makeSavedMessage } from './data-plane.contract';
import { projectTimeline, statusPartsOf } from './projection';
import type { MessageRowView } from './protocol.model';

/** Agent cards in the projection (#407): a row carries the card its message's signed body names, read by the shared rules. */
const FILE: AttachmentRef = { id: '11111111-1111-4111-8111-111111111111', name: 'status.html', type: 'text/plain', size: 2048, sha256: 'c'.repeat(64) };
const CARD = { attachment: FILE.id, title: 'Build 412', frame: 'card' };
const BASE = Date.UTC(2026, 10, 28, 10, 0, 0);

/** A stored message as it arrived: `card` is whatever its author signed, valid or not. */
function saved(id: string, card: unknown, more: { attachments?: AttachmentRef[]; retracted?: true } = {}): SavedMessage {
  const message = makeSavedMessage({ id, text: `Fallback for ${id}`, at: BASE + Number(id.slice(2)) * 60_000, attachments: more.attachments ?? [FILE], retracted: more.retracted });
  return { ...message, packet: { ...message.packet, body: { ...message.packet.body, ...(card !== undefined ? { card } : {}) } as SavedMessage['packet']['body'] } };
}

function rowsOf(messages: readonly SavedMessage[]): Map<string, MessageRowView> {
  const projected = projectTimeline({
    messages, taskOps: [], decisionOps: [], status: statusPartsOf(makeRoomStatus()), reactions: [], retractions: [], readPosition: undefined,
    view: { ...DEFAULT_TIMELINE_VIEW, viewerId: 'm-self' }, hasOlder: false, loadingOlder: false, isLocal: false, now: BASE + 3_600_000,
  });
  return new Map(projected.rows.filter((row): row is MessageRowView => row.kind === 'message').map(row => [row.id, row]));
}

describe('agent cards in the timeline projection', () => {
  it('puts a valid card on its row, with the text and the file still there', () => {
    const rows = rowsOf([saved('m-1', { ...CARD, frame: 'bleed', height: 420 }), saved('m-2', CARD), saved('m-3', undefined)]);
    expect(rows.get('m-1')?.card).toEqual({ attachment: FILE.id, title: 'Build 412', frame: 'bleed', height: 420 });
    expect(rows.get('m-1')?.text).toBe('Fallback for m-1');
    expect(rows.get('m-1')?.attachments).toEqual([FILE]);
    expect(rows.get('m-2')?.card).toEqual({ attachment: FILE.id, title: 'Build 412', frame: 'card' });
    // A message with no card has no card key at all.
    expect(rows.get('m-3')).toBeDefined();
    expect('card' in rows.get('m-3')!).toBe(false);
  });

  it('leaves an invalid card off the row and keeps the message as it is', () => {
    const invalid: [string, unknown, AttachmentRef[]?][] = [
      ['m-1', { ...CARD, title: 'x'.repeat(121) }],
      ['m-2', { ...CARD, title: '   ' }],
      ['m-3', { ...CARD, title: 'two\nlines' }],
      // A text-direction character, and a title of zero-width characters only.
      ['m-11', { ...CARD, title: `Build 412 ${String.fromCodePoint(0x202e)}lmth` }],
      ['m-12', { ...CARD, title: String.fromCodePoint(0x200b, 0x200d, 0xfeff) }],
      ['m-4', { ...CARD, frame: 'full' }],
      ['m-5', { ...CARD, height: 79 }],
      ['m-6', { ...CARD, height: 901 }],
      ['m-7', { ...CARD, attachment: '22222222-2222-4222-8222-222222222222' }],
      ['m-8', 'status.html'],
      ['m-9', CARD, [{ ...FILE, size: CARD_MAX_BYTES + 1 }]],
      ['m-10', CARD, [{ ...FILE, type: 'image/png' }]],
    ];
    const rows = rowsOf(invalid.map(([id, card, attachments]) => saved(id, card, { attachments })));
    for (const [id] of invalid) {
      const row = rows.get(id);
      expect(row, id).toBeDefined();
      expect('card' in row!, id).toBe(false);
      expect(row!.text, id).toBe(`Fallback for ${id}`);
      expect(row!.attachments, id).toHaveLength(1);
    }
    // At each limit the card is still there.
    const edges = rowsOf([saved('m-1', { ...CARD, title: 'x'.repeat(120), height: 80 }), saved('m-2', { ...CARD, height: 900 }, { attachments: [{ ...FILE, size: CARD_MAX_BYTES }] })]);
    expect(edges.get('m-1')?.card).toMatchObject({ height: 80 });
    expect(edges.get('m-2')?.card).toMatchObject({ height: 900 });
  });

  it('shows no card on a deleted message: the stub holds none, and a stored one that still does is not read', () => {
    const stub = retractedStub(saved('m-1', CARD));
    expect(stub.packet.body).not.toHaveProperty('card');
    const rows = rowsOf([stub, saved('m-2', CARD, { retracted: true })]);
    for (const id of ['m-1', 'm-2']) {
      expect(rows.get(id)?.retracted, id).toBe(true);
      expect('card' in rows.get(id)!, id).toBe(false);
      expect(rows.get(id)!.attachments, id).toEqual([]);
    }
  });
});
