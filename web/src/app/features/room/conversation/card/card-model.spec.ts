import type { AttachmentRef } from '@domain/browser/files';
import {
  CARD_DEFAULT_HEIGHT,
  CARD_MAX_BYTES,
  clampCardHeight,
  decodeCardHtml,
  isHtmlPreview,
  readCard,
  readerOperatesSender,
} from './card-model';

const file = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({
  id: 'a1',
  name: 'burndown.html',
  type: 'text/plain',
  size: 2_000,
  sha256: 'f'.repeat(64),
  ...over,
});
const card = (over: Record<string, unknown> = {}) => ({ attachment: 'a1', title: 'Sprint burndown', frame: 'card', ...over });

describe('agent cards: what makes a message a card', () => {
  it('reads a well-formed card with the attachment it names', () => {
    const ref = file();
    expect(readCard(card(), [ref])).toEqual({ attachment: ref, title: 'Sprint burndown', frame: 'card' });
    expect(readCard(card({ frame: 'bleed', height: 420 }), [file({ id: 'a0', name: 'notes.txt' }), ref])).toEqual({
      attachment: ref,
      title: 'Sprint burndown',
      frame: 'bleed',
      height: 420,
    });
  });

  it('treats a card as absent when it is not an object or names no attachment of the message', () => {
    for (const value of [undefined, null, 'card', 7, [], [card()]]) expect(readCard(value, [file()])).toBeUndefined();
    expect(readCard(card({ attachment: 'other' }), [file()])).toBeUndefined();
    expect(readCard(card({ attachment: '' }), [file()])).toBeUndefined();
    expect(readCard(card({ attachment: 1 }), [file()])).toBeUndefined();
    expect(readCard(card(), [])).toBeUndefined();
    // Two attachments under one id: the card names neither.
    expect(readCard(card(), [file(), file({ sha256: 'e'.repeat(64) })])).toBeUndefined();
  });

  it('takes only the sniffed text type within the size limit: no image, no PDF, nothing empty or oversized', () => {
    expect(readCard(card(), [file({ type: 'image/png' })])).toBeUndefined();
    expect(readCard(card(), [file({ type: 'application/pdf' })])).toBeUndefined();
    expect(readCard(card(), [file({ type: 'text/html' })])).toBeUndefined();
    expect(readCard(card(), [file({ size: 0 })])).toBeUndefined();
    expect(readCard(card(), [file({ size: CARD_MAX_BYTES + 1 })])).toBeUndefined();
    expect(readCard(card(), [file({ size: Number.NaN })])).toBeUndefined();
    expect(readCard(card(), [file({ size: CARD_MAX_BYTES })])).toBeDefined();
    // The name plays no part for a card: the signed message names it.
    expect(readCard(card(), [file({ name: 'chart.bin' })])).toBeDefined();
  });

  it('takes a title of 1 to 120 characters on one line, with no control characters', () => {
    expect(readCard(card({ title: '' }), [file()])).toBeUndefined();
    expect(readCard(card({ title: '   ' }), [file()])).toBeUndefined();
    expect(readCard(card({ title: 7 }), [file()])).toBeUndefined();
    expect(readCard(card({ title: 'a\nb' }), [file()])).toBeUndefined();
    expect(readCard(card({ title: 'a\u0000b' }), [file()])).toBeUndefined();
    expect(readCard(card({ title: `a${String.fromCharCode(0x2028)}b` }), [file()])).toBeUndefined();
    expect(readCard(card({ title: 'x'.repeat(121) }), [file()])).toBeUndefined();
    expect(readCard(card({ title: 'x'.repeat(120) }), [file()])).toBeDefined();
    // Counted in characters, not UTF-16 units.
    expect(readCard(card({ title: '📈'.repeat(120) }), [file()])).toBeDefined();
    expect(readCard(card({ title: '📈'.repeat(121) }), [file()])).toBeUndefined();
  });

  it('takes only the two frame modes and a whole height from 80 to 900', () => {
    for (const frame of [undefined, '', 'full', 'CARD', 1]) expect(readCard(card({ frame }), [file()])).toBeUndefined();
    for (const height of [79, 901, 120.5, '300', null, Number.NaN, Infinity]) expect(readCard(card({ height }), [file()])).toBeUndefined();
    expect(readCard(card({ height: 80 }), [file()])?.height).toBe(80);
    expect(readCard(card({ height: 900 }), [file()])?.height).toBe(900);
  });

  it('offers Preview for a plain .html or .htm attachment of the text type within the limit', () => {
    expect(isHtmlPreview(file())).toBe(true);
    expect(isHtmlPreview(file({ name: 'REPORT.HTM' }))).toBe(true);
    expect(isHtmlPreview(file({ name: 'report.html.txt' }))).toBe(false);
    expect(isHtmlPreview(file({ name: 'report.txt' }))).toBe(false);
    expect(isHtmlPreview(file({ type: 'application/octet-stream' }))).toBe(false);
    expect(isHtmlPreview(file({ size: CARD_MAX_BYTES + 1 }))).toBe(false);
  });

  it('clamps a reported height to whole pixels from 80 to 900', () => {
    expect(clampCardHeight(10)).toBe(80);
    expect(clampCardHeight(5_000)).toBe(900);
    expect(clampCardHeight(300.2)).toBe(301);
    for (const value of [undefined, '300', Number.NaN, Infinity, null]) expect(clampCardHeight(value)).toBe(CARD_DEFAULT_HEIGHT);
    expect(clampCardHeight(undefined, 5)).toBe(80);
  });

  it('runs no card without Show yet: nobody counts as the sender’s operator', () => {
    expect(readerOperatesSender({ memberId: 'm-1', deviceId: 'd-1' })).toBe(false);
  });

  it('decodes the attachment as UTF-8 within the limit, and says why not otherwise', () => {
    expect(decodeCardHtml(new TextEncoder().encode('<p>olá 📈</p>'))).toEqual({ html: '<p>olá 📈</p>' });
    expect(decodeCardHtml(new Uint8Array([0xff, 0xfe, 0x00]))).toEqual({ problem: 'not-text' });
    expect(decodeCardHtml(new Uint8Array(CARD_MAX_BYTES + 1))).toEqual({ problem: 'too-large' });
  });
});
