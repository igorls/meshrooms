import { describe, expect, test } from 'bun:test';
import {
  CARD_ATTACHMENT_TYPE, CARD_MAX_BYTES, CARD_MAX_HEIGHT, CARD_MIN_HEIGHT, CARD_TITLE_MAX,
  isCardPayload, messageCard, validCardFrame, validCardHeight, validCardTitle,
} from './card';
import { attachmentText, shownText, validAttachments, type AttachmentRef } from './files';
import { historyChunks, selectHistoryEntries } from './history-exchange';
import { buildHistoryHave, isHistoryPacket, validAudienceUntil, validMessageSeq, validMessageVisibility } from './history-sync';
import { base64, encode, verify } from './protocol';
import { retractedStub } from './retractions';
import { validateThreadFields } from './work-threads';
import { isValidTopicTag } from './work-topics';

const ROOM = '11111111-1111-4111-8111-111111111111', MEMBER = '22222222-2222-4222-8222-222222222222';
const FILE_ID = '33333333-3333-4333-8333-333333333333', OTHER_ID = '44444444-4444-4444-8444-444444444444';
const file = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({ id: FILE_ID, name: 'burndown.html', type: 'text/plain', size: 2_000, sha256: 'f'.repeat(64), ...over });
const card = (over: Record<string, unknown> = {}) => ({ attachment: FILE_ID, title: 'Sprint burndown', frame: 'card' as const, ...over });
const separators = String.fromCharCode(0x2028, 0x2029);

describe('messageCard: the one rule set every device reads a card by', () => {
  test('reads a well-formed card and hands back only the fields it knows', () => {
    expect(messageCard(card(), [file()])).toEqual({ attachment: FILE_ID, title: 'Sprint burndown', frame: 'card' });
    expect(messageCard(card({ frame: 'bleed', height: 420 }), [file({ id: OTHER_ID, name: 'notes.txt' }), file()]))
      .toEqual({ attachment: FILE_ID, title: 'Sprint burndown', frame: 'bleed', height: 420 });
    // A field a later version adds is left out, never a reason to refuse the card.
    expect(messageCard(card({ actions: [{ run: 'x' }], src: 'https://example.test/x' }), [file()])).toEqual({ attachment: FILE_ID, title: 'Sprint burndown', frame: 'card' });
  });

  test('a card that is not an object, or names no single attachment of its own message, is absent', () => {
    for (const value of [undefined, null, 'card', 7, true, [], [card()]]) expect(messageCard(value, [file()])).toBeUndefined();
    expect(messageCard(card({ attachment: OTHER_ID }), [file()])).toBeUndefined();
    expect(messageCard(card({ attachment: '' }), [file()])).toBeUndefined();
    expect(messageCard(card({ attachment: 1 }), [file()])).toBeUndefined();
    expect(messageCard(card({ attachment: undefined }), [file()])).toBeUndefined();
    expect(messageCard(card(), [])).toBeUndefined();
    expect(messageCard(card(), undefined)).toBeUndefined();
    expect(messageCard(card(), 'files' as never)).toBeUndefined();
    // Two attachments under one id: the card names neither.
    expect(messageCard(card(), [file(), file({ sha256: 'e'.repeat(64) })])).toBeUndefined();
  });

  test('the attachment is the sniffed text type, from 1 byte to 512 KB', () => {
    expect(CARD_MAX_BYTES).toBe(524_288);
    expect(CARD_ATTACHMENT_TYPE).toBe('text/plain');
    expect(messageCard(card(), [file({ size: 1 })])).toBeDefined();
    expect(messageCard(card(), [file({ size: CARD_MAX_BYTES })])).toBeDefined();
    expect(messageCard(card(), [file({ size: CARD_MAX_BYTES + 1 })])).toBeUndefined();
    expect(messageCard(card(), [file({ size: 0 })])).toBeUndefined();
    expect(messageCard(card(), [file({ size: Number.NaN })])).toBeUndefined();
    for (const type of ['text/html', 'image/png', 'application/pdf', 'application/octet-stream', '']) expect(messageCard(card(), [file({ type })])).toBeUndefined();
    // The name plays no part: the signed message names the card.
    expect(messageCard(card(), [file({ name: 'chart.bin' })])).toBeDefined();
    expect(isCardPayload({ type: 'text/plain', size: CARD_MAX_BYTES })).toBe(true);
    expect(isCardPayload({ type: 'text/plain', size: CARD_MAX_BYTES + 1 })).toBe(false);
  });

  test('the title is 1 to 120 characters on one line, not blank, with no control characters', () => {
    expect(CARD_TITLE_MAX).toBe(120);
    for (const title of ['x', 'x'.repeat(120), ' Build 412 ', 'Olá, sprint ✔', '📈'.repeat(120)]) expect(validCardTitle(title)).toBe(true);
    expect(validCardTitle('x'.repeat(121))).toBe(false);
    // Counted in code points, not UTF-16 units: 120 emoji are 240 units, and 121 are one too many.
    expect(validCardTitle('📈'.repeat(121))).toBe(false);
    expect(validCardTitle('x'.repeat(100_000))).toBe(false);
    for (const title of ['', ' ', '   ', String.fromCharCode(0xa0), 'a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0085b', `a${separators[0]}b`, `a${separators[1]}b`])
      expect(validCardTitle(title)).toBe(false);
    for (const title of [undefined, null, 7, ['x'], { toString: () => 'x' }]) expect(validCardTitle(title)).toBe(false);
    expect(messageCard(card({ title: 'x'.repeat(120) }), [file()])).toBeDefined();
    expect(messageCard(card({ title: 'x'.repeat(121) }), [file()])).toBeUndefined();
    expect(messageCard(card({ title: '   ' }), [file()])).toBeUndefined();
    expect(messageCard(card({ title: undefined }), [file()])).toBeUndefined();
  });

  test('a title holds no bidirectional control characters, at each edge of their ranges', () => {
    const at = (code: number) => `Build${String.fromCodePoint(code)}412`;
    // U+061C, U+200E and U+200F, U+202A to U+202E, U+2066 to U+2069: refused wherever they stand.
    for (const code of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(validCardTitle(at(code)), code.toString(16)).toBe(false);
      expect(validCardTitle(`${String.fromCodePoint(code)}Build 412`), code.toString(16)).toBe(false);
      expect(validCardTitle(`Build 412${String.fromCodePoint(code)}`), code.toString(16)).toBe(false);
      expect(messageCard(card({ title: at(code) }), [file()]), code.toString(16)).toBeUndefined();
    }
    // Their neighbours on each side are ordinary characters: a title may hold them (U+2029 is the paragraph separator).
    for (const code of [0x061b, 0x061d, 0x200d, 0x2010, 0x202f, 0x2065, 0x206a]) {
      expect(validCardTitle(at(code)), code.toString(16)).toBe(true);
      expect(messageCard(card({ title: at(code) }), [file()]), code.toString(16)).toBeDefined();
    }
    expect(validCardTitle(at(0x2029))).toBe(false);
    // Text in a right-to-left script needs none of them.
    expect(validCardTitle(String.fromCodePoint(0x05e9, 0x05dc, 0x05d5, 0x05dd))).toBe(true);
  });

  test('a title has at least one visible character: white space, zero-width and format characters alone are no title', () => {
    const of = (...codes: number[]) => String.fromCodePoint(...codes);
    // Each alone, and all together: nothing to read.
    const unseen = [0x20, 0xa0, 0x3000, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xad, 0x180e, 0x115f, 0x3164, 0xfe0f];
    for (const code of unseen) expect(validCardTitle(of(code)), code.toString(16)).toBe(false);
    expect(validCardTitle(of(...unseen))).toBe(false);
    expect(validCardTitle(of(0x200b).repeat(120))).toBe(false);
    expect(messageCard(card({ title: of(0x200b, 0x200d, 0xfeff) }), [file()])).toBeUndefined();
    // One visible character is enough, and the others may stand beside it (a joiner inside an emoji, a soft hyphen).
    for (const code of unseen) expect(validCardTitle(`x${of(code)}`), code.toString(16)).toBe(true);
    expect(validCardTitle(of(0x200b, 0x78, 0x200b))).toBe(true);
    expect(validCardTitle(of(0x1f468, 0x200d, 0x1f4bb))).toBe(true);
    expect(messageCard(card({ title: of(0x200b, 0x78) }), [file()])).toBeDefined();
  });

  test('a title holds no tag characters, at each edge of their range, with or without text before them', () => {
    const of = (...codes: number[]) => String.fromCodePoint(...codes);
    // U+E0000 to U+E007F spell text nobody sees: "run tools" in tag characters, after a title that reads as usual.
    const hidden = Array.from('run tools', c => of(0xe0000 + c.charCodeAt(0))).join('');
    expect(validCardTitle(`Build 412${hidden}`)).toBe(false);
    for (const code of [0xe0000, 0xe0001, 0xe0020, 0xe007e, 0xe007f]) {
      expect(validCardTitle(`Build 412${of(code)}`), code.toString(16)).toBe(false);
      expect(validCardTitle(`${of(code)}Build 412`), code.toString(16)).toBe(false);
      expect(validCardTitle(of(code)), code.toString(16)).toBe(false);
    }
    // Just outside the range on both sides, a title with text is one still.
    for (const code of [0xdffff, 0xe0080, 0xe0100]) expect(validCardTitle(`Build 412${of(code)}`), code.toString(16)).toBe(true);
    // A flag spelled with tag characters goes with them; one made of regional indicators is two symbols and stays.
    expect(validCardTitle(of(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f))).toBe(false);
    expect(validCardTitle(of(0x1f1e7, 0x1f1f7))).toBe(true);
  });

  test('something to read is a letter, number, punctuation mark or symbol that draws something: blank ones are no title', () => {
    const of = (...codes: number[]) => String.fromCodePoint(...codes);
    // The blank braille pattern, the null notehead, the Hangul fillers, a combining mark with nothing under it, a
    // private-use and an unassigned code point: alone, repeated, between spaces or together.
    const blank = [0x2800, 0x1d159, 0x3164, 0x115f, 0x1160, 0xffa0, 0x0301, 0xfe0f, 0xe000, 0xe0080];
    for (const code of blank) {
      expect(validCardTitle(of(code)), code.toString(16)).toBe(false);
      expect(validCardTitle(` ${of(code)} ${of(code)} `), code.toString(16)).toBe(false);
      expect(validCardTitle(`${of(code)}x`), code.toString(16)).toBe(true);
    }
    expect(validCardTitle(of(...blank, 0x200b, 0xa0))).toBe(false);
    // The neighbours of the blank pattern are dots to read.
    for (const code of [0x27ff, 0x2801, 0x28ff]) expect(validCardTitle(of(code)), code.toString(16)).toBe(true);
    // One of each kind that counts, and emoji with a joiner or a variation selector inside.
    for (const title of ['a', '7', '-', '+', of(0x4f60, 0x597d), of(0x0645, 0x0631), of(0xd55c), of(0x2764, 0xfe0f), of(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467), `1${of(0xfe0f, 0x20e3)}`, of(0x1f44d, 0x1f3fd), 'e' + of(0x0301)])
      expect(validCardTitle(title), title).toBe(true);
  });

  test('the frame is card or bleed, and the height a whole number from 80 to 900 when given', () => {
    expect([CARD_MIN_HEIGHT, CARD_MAX_HEIGHT]).toEqual([80, 900]);
    for (const frame of ['card', 'bleed']) expect(validCardFrame(frame)).toBe(true);
    for (const frame of [undefined, '', 'full', 'CARD', 'Bleed', 1, null]) { expect(validCardFrame(frame)).toBe(false); expect(messageCard(card({ frame }), [file()])).toBeUndefined(); }
    for (const height of [80, 81, 899, 900]) { expect(validCardHeight(height)).toBe(true); expect(messageCard(card({ height }), [file()])?.height).toBe(height); }
    for (const height of [79, 901, 0, -80, 120.5, '300', null, Number.NaN, Infinity]) { expect(validCardHeight(height)).toBe(false); expect(messageCard(card({ height }), [file()])).toBeUndefined(); }
    expect(messageCard(card(), [file()])).not.toHaveProperty('height');
  });
});

/** A device key as rooms use them (ECDSA P-256), for signing message bodies the way a sender does. */
async function signer() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', pair.publicKey));
  const sign = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, encode(value)));
  return { publicKey, sign };
}
const cardBody = (over: Record<string, unknown> = {}) => ({
  kind: 'message' as const, roomId: ROOM, id: '55555555-5555-4555-8555-555555555555', deviceId: 'a'.repeat(64), memberId: MEMBER,
  text: 'Sprint burndown: 14 of 20 points done, 3 days left.', at: 1_800_000_000_000, visibility: 'members' as const, seq: 1, audienceUntil: 1_700_000_000_000,
  attachments: [file()], card: card({ height: 320 }), ...over,
});

describe('the card is inside what the message signs', () => {
  test('adding, removing or changing a card breaks the signature; carrying it unchanged does not', async () => {
    const { publicKey, sign } = await signer();
    const body = cardBody(), signature = await sign(body);
    expect(await verify(publicKey, body, signature)).toBe(true);
    // What a relay, a store or a history exchange does to it: serialise and parse.
    expect(await verify(publicKey, JSON.parse(JSON.stringify(body)), signature)).toBe(true);

    const { card: _dropped, ...stripped } = body;
    expect(await verify(publicKey, stripped, signature)).toBe(false);
    for (const change of [{ title: 'Sprint burndown!' }, { frame: 'bleed' }, { height: 321 }, { height: undefined }, { attachment: OTHER_ID }, { extra: 1 }])
      expect(await verify(publicKey, { ...body, card: { ...body.card, ...change } }, signature)).toBe(false);
    // The attachment the card names can't be swapped under it either.
    expect(await verify(publicKey, { ...body, attachments: [file({ sha256: 'e'.repeat(64) })] }, signature)).toBe(false);

    // A message signed without a card can't be given one on the way.
    const plain = cardBody({ card: undefined }); delete (plain as { card?: unknown }).card;
    const plainSignature = await sign(plain);
    expect(await verify(publicKey, plain, plainSignature)).toBe(true);
    expect(await verify(publicKey, { ...plain, card: card() }, plainSignature)).toBe(false);
  });
});

/**
 * The checks a device from before cards runs on an incoming message, copied as they were released and frozen here on
 * purpose (they must not import card.ts or learn about the field): the attachment rules, then the message rules of the
 * live receive path. A message with a card has to pass them unchanged, or older devices would lose it.
 */
const RELEASED_FILE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'application/octet-stream'];
const RELEASED_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024, RELEASED_MAX_MESSAGE_ATTACHMENTS = 4;
function releasedCleanName(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value : '';
  const base = raw.split(/[\/]/).pop() || '';
  const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/^\.+/, '').trim().slice(0, 120);
  return clean || fallback;
}
const releasedUuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
const releasedIsSha256 = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const releasedDimension = (v: unknown) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 65535);
function releasedValidAttachments(list: unknown): boolean {
  if (!Array.isArray(list) || !list.length || list.length > RELEASED_MAX_MESSAGE_ATTACHMENTS) return false;
  const ids = new Set<string>();
  for (const a of list) {
    if (!a || typeof a !== 'object' || !releasedUuid(a.id) || ids.has(a.id) || !releasedIsSha256(a.sha256) || !RELEASED_FILE_TYPES.includes(a.type)) return false;
    if (typeof a.name !== 'string' || !a.name || releasedCleanName(a.name, '') !== a.name) return false;
    if (!Number.isSafeInteger(a.size) || a.size < 1 || a.size > RELEASED_MAX_ATTACHMENT_BYTES || !releasedDimension(a.width) || !releasedDimension(a.height)) return false;
    if (Object.keys(a).some(key => !['id', 'name', 'type', 'size', 'sha256', 'width', 'height'].includes(key))) return false;
    ids.add(a.id);
  }
  return true;
}
const isId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
function releasedAcceptsMessage(b: any, memberId: string): boolean {
  if (b.memberId !== memberId || typeof b.text !== 'string' || !b.text.trim() || b.text.length > 4000 || !Number.isSafeInteger(b.at) || b.at < 0 || b.at > 8_640_000_000_000_000) return false;
  if (b.replyTo !== undefined && !isId(b.replyTo)) return false;
  if (b.attachments !== undefined && !releasedValidAttachments(b.attachments)) return false;
  if (!validMessageVisibility(b.visibility) || !validMessageSeq(b.seq) || !validAudienceUntil(b.audienceUntil)) return false;
  if (!validateThreadFields({ id: b.id, threadId: b.threadId, surface: b.surface })) return false;
  if (b.topicTag !== undefined && !isValidTopicTag(b.topicTag)) return false;
  return true;
}

describe('devices from before cards', () => {
  test('the frozen copy of the released attachment rules still agrees with the current ones', () => {
    for (const list of [[file()], [file({ type: 'text/html' })], [file({ size: 0 })], [file(), file()], [file({ name: '../x.html' })], [], [{ ...file(), card: true }]])
      expect(releasedValidAttachments(list)).toBe(validAttachments(list));
  });

  test('accept a message with a card as text plus a file, and its signature verifies there', async () => {
    const { publicKey, sign } = await signer();
    const body = cardBody(), signature = await sign(body);
    // As it arrives: parsed from the wire, the card field and all.
    const arrived = JSON.parse(JSON.stringify({ body, signature })) as { body: ReturnType<typeof cardBody>; signature: string };
    expect(await verify(publicKey, arrived.body, arrived.signature)).toBe(true);
    expect(releasedAcceptsMessage(arrived.body, MEMBER)).toBe(true);
    // What such a device shows: the fallback text and one text/plain file. No attachment type it doesn't know.
    expect(shownText(arrived.body)).toBe('Sprint burndown: 14 of 20 points done, 3 days left.');
    expect(arrived.body.attachments).toEqual([{ id: FILE_ID, name: 'burndown.html', type: 'text/plain', size: 2_000, sha256: 'f'.repeat(64) }]);
    expect(RELEASED_FILE_TYPES).toContain(arrived.body.attachments[0]!.type);
    // It keeps the body as it came, so what it serves on to others still verifies and still carries the card.
    const served = JSON.parse(JSON.stringify(arrived));
    expect(await verify(publicKey, served.body, served.signature)).toBe(true);
    expect(messageCard(served.body.card, served.body.attachments)).toEqual({ attachment: FILE_ID, title: 'Sprint burndown', frame: 'card', height: 320 });
  });

  test('a card that fails its rules never costs the message: it is accepted and verified the same, and only the card is absent', async () => {
    const { publicKey, sign } = await signer();
    for (const bad of [card({ title: '' }), card({ title: 'x'.repeat(121) }), card({ frame: 'full' }), card({ height: 901 }), card({ attachment: OTHER_ID }), 'card', 7, null, [], { nested: { deep: true } }]) {
      const body = cardBody({ card: bad }), signature = await sign(body);
      expect(releasedAcceptsMessage(body, MEMBER)).toBe(true);
      expect(await verify(publicKey, body, signature)).toBe(true);
      expect(messageCard(body.card, body.attachments)).toBeUndefined();
      expect(shownText(body)).toBe(body.text);
    }
    // Over the size limit for a card, the file is still a valid attachment and the message a valid message.
    const large = cardBody({ attachments: [file({ size: CARD_MAX_BYTES + 1 })] });
    expect(releasedAcceptsMessage(large, MEMBER)).toBe(true);
    expect(messageCard(large.card, large.attachments)).toBeUndefined();
  });

  test('the stand-in text of a message of files alone reads as no text, which is why a card needs its own', () => {
    const body = cardBody({ text: attachmentText([file()]) });
    expect(body.text).toBe('Attached burndown.html');
    expect(shownText(body)).toBe('');
  });
});

describe('a card goes where its message goes, and no further', () => {
  const stored = (body: ReturnType<typeof cardBody>, signature = 'sig') => ({ packet: { body, signature }, targets: ['b'.repeat(64)], receipts: [] as string[], receivedAt: 5 });

  test('a deleted message keeps nothing of its card: the stub drops the field with the text and the files', () => {
    const stub = retractedStub(stored(cardBody()));
    expect(stub.retracted).toBe(true);
    expect(stub.packet.body).not.toHaveProperty('card');
    expect(stub.packet.body).not.toHaveProperty('attachments');
    expect(JSON.stringify(stub)).not.toContain('Sprint burndown');
    expect(messageCard((stub.packet.body as { card?: unknown }).card, undefined)).toBeUndefined();
  });

  test('history sync serves the stored body as it is, so the card arrives signed and whole', async () => {
    const { publicKey, sign } = await signer();
    const body = cardBody({ visibility: 'room', audienceUntil: undefined }); delete (body as { audienceUntil?: number }).audienceUntil;
    const held = stored(body, await sign(body)), requester = 'c'.repeat(64);
    const status = { devices: [{ id: requester, publicKey: '', label: 'Phone', memberId: MEMBER, admittedAt: 1 }], members: [{ id: MEMBER, name: 'Sam' }] };
    const { entries } = selectHistoryEntries([held], buildHistoryHave(ROOM, []), requester, status);
    expect(entries).toHaveLength(1);
    // The very packet that was stored: nothing rebuilds a body from the fields it knows.
    expect(entries[0]).toBe(held.packet);
    const [chunk] = historyChunks(ROOM, entries);
    const wire = JSON.parse(JSON.stringify(chunk));
    expect(isHistoryPacket(wire, ROOM)).toBe(true);
    expect(JSON.stringify(wire.entries[0].body)).toBe(JSON.stringify(body));
    expect(await verify(publicKey, wire.entries[0].body, wire.entries[0].signature)).toBe(true);
    expect(messageCard(wire.entries[0].body.card, wire.entries[0].body.attachments)).toEqual({ attachment: FILE_ID, title: 'Sprint burndown', frame: 'card', height: 320 });
    // Altered on the way by whoever served it: the entry no longer verifies.
    wire.entries[0].body.card.title = 'Pay here';
    expect(await verify(publicKey, wire.entries[0].body, wire.entries[0].signature)).toBe(false);
  });
});
