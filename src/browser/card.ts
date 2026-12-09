import type { AttachmentRef } from './files';

/**
 * Agent cards (#407). A message may name one of its own attachments as a card:
 *
 *     card?: { attachment: string, title: string, frame: 'card' | 'bleed', height?: number }
 *
 * The field sits in the signed message body, so nobody between the author and a reader can add, remove or change it.
 * The attachment keeps the type `sniff` gives an HTML file (`text/plain`): a type outside the known list would make
 * older devices drop the whole message. The message text is the card's fallback, the only thing agents, notifications
 * and text surfaces show.
 *
 * A `card` that fails any rule here is treated as absent. It is never a reason to refuse or change the message: the
 * stored body stays exactly as it was signed (history sync serves it on, and its signature must still verify), and
 * devices with and without cards keep the same history. So nothing validates the field on receipt; `messageCard` runs
 * wherever a card is shown or listed, in the page and in the bridge alike, and it is the only place the rules live.
 */
export type CardFrameMode = 'card' | 'bleed';
export type MessageCard = { attachment: string; title: string; frame: CardFrameMode; height?: number };

/** The most HTML a card may hold. */
export const CARD_MAX_BYTES = 512 * 1024;
/** A title's length, counted in code points. */
export const CARD_TITLE_MAX = 120;
/** The frame's height in CSS pixels. */
export const CARD_MIN_HEIGHT = 80;
export const CARD_MAX_HEIGHT = 900;
/** The type `sniff` gives an HTML file: there is no HTML attachment type, and none must be added. */
export const CARD_ATTACHMENT_TYPE = 'text/plain';

// What a title may not contain anywhere: control characters, the line and paragraph separators (U+2028, U+2029: a
// title is one line), the bidirectional controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), which
// could reorder the text shown around a title, and the tag characters (U+E0000 to U+E007F), which spell text that no
// reader sees and a program reading the title does. A flag emoji spelled with tag characters is refused with them.
const TITLE_REFUSED = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\u{E0000}-\u{E007F}]/u;
// Something to read: a letter, a number, punctuation or a symbol. Spaces, marks, format characters (the zero-width
// space and joiners, the word joiner, the byte order mark) and unassigned code points are not, alone or together. Nor
// is a letter or symbol that draws nothing: one invisible by default (the Hangul fillers), the blank braille pattern
// (U+2800) or the null notehead (U+1D159). A joiner or a variation selector inside an emoji is fine: the emoji shows.
const TITLE_VISIBLE = /(?![\p{Default_Ignorable_Code_Point}\u2800\u{1D159}])[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * A title: 1 to 120 characters (code points) on one line, with at least one visible character, and no control,
 * bidirectional control or tag characters.
 */
export function validCardTitle(title: unknown): title is string {
  // 120 code points are at most 240 UTF-16 units, so a longer string is never counted.
  if (typeof title !== 'string' || title.length > CARD_TITLE_MAX * 2 || TITLE_REFUSED.test(title) || !TITLE_VISIBLE.test(title)) return false;
  return Array.from(title).length <= CARD_TITLE_MAX;
}

export const validCardFrame = (frame: unknown): frame is CardFrameMode => frame === 'card' || frame === 'bleed';

/** A preferred height: a whole number of pixels from 80 to 900. */
export const validCardHeight = (height: unknown): height is number =>
  typeof height === 'number' && Number.isInteger(height) && height >= CARD_MIN_HEIGHT && height <= CARD_MAX_HEIGHT;

/** Whether an attachment can be a card's HTML: the sniffed text type, not empty, within the size limit. */
export const isCardPayload = (ref: Pick<AttachmentRef, 'type' | 'size'>): boolean =>
  ref.type === CARD_ATTACHMENT_TYPE && Number.isFinite(ref.size) && ref.size > 0 && ref.size <= CARD_MAX_BYTES;

/**
 * The card a message carries, or undefined: `card` is the body's field as received (anything) and `attachments` the
 * message's own. Every rule must hold; one that doesn't makes the card absent. Fields this version doesn't know are
 * left out of the result, never a reason to refuse.
 */
export function messageCard(card: unknown, attachments: readonly AttachmentRef[] | undefined): MessageCard | undefined {
  if (!card || typeof card !== 'object' || Array.isArray(card) || !Array.isArray(attachments)) return undefined;
  const { attachment, title, frame, height } = card as Record<string, unknown>;
  if (typeof attachment !== 'string' || !attachment) return undefined;
  const named = attachments.filter(ref => ref?.id === attachment);
  if (named.length !== 1 || !isCardPayload(named[0]!)) return undefined;
  if (!validCardTitle(title) || !validCardFrame(frame)) return undefined;
  if (height !== undefined && !validCardHeight(height)) return undefined;
  return { attachment, title, frame, ...(height !== undefined ? { height } : {}) };
}
