/**
 * Agent cards (#407): what makes a message a card, read as untrusted input.
 *
 * A card is a message whose signed body names one of its own attachments as a card:
 * `card: { attachment, title, frame, height? }`. The message text is the card's fallback, the only thing agents,
 * notifications and text surfaces show. A `card` that fails any check here is treated as absent, never as a reason to
 * drop or change the message, so clients with and without cards keep the same history.
 *
 * The attachment keeps the type the sniffer gives an HTML file (`text/plain`): "is HTML" means named by the card,
 * `text/plain`, and within the size limit. A plain `.html` attachment with no card gets Preview in the same frame.
 *
 * The rules and limits are the shared protocol's (`@domain/browser/card`), the ones the bridge reads a card by too, so
 * the two can't drift. This file adds only what the page needs on top: the attachment itself and the frame's heights.
 */
import { CARD_MAX_BYTES, CARD_MAX_HEIGHT, CARD_MIN_HEIGHT, isCardPayload, messageCard, type CardFrameMode } from '@domain/browser/card';
import type { AttachmentRef } from '@domain/browser/files';

export { CARD_ATTACHMENT_TYPE, CARD_MAX_BYTES, CARD_MAX_HEIGHT, CARD_MIN_HEIGHT, CARD_TITLE_MAX, type CardFrameMode } from '@domain/browser/card';
/** The height a card starts at when it asks for none, until it reports its own. */
export const CARD_DEFAULT_HEIGHT = 240;

/** A card as the stream shows it: checked, with the attachment it names. */
export interface MessageCard {
  readonly attachment: AttachmentRef;
  readonly title: string;
  readonly frame: CardFrameMode;
  /** The height the author prefers, when they gave one. */
  readonly height?: number;
}

/**
 * The card a message carries, or undefined: `card` is the message body's field as received (anything), and
 * `attachments` the message's own. Every rule is the shared protocol's (`messageCard`); one that doesn't hold makes the
 * card absent. What the page adds is the attachment itself: it is one of the row's, or there is no card.
 */
export function readCard(card: unknown, attachments: readonly AttachmentRef[]): MessageCard | undefined {
  const valid = messageCard(card, attachments);
  const attachment = valid && attachments.find(ref => ref.id === valid.attachment);
  if (!valid || !attachment) return undefined;
  return { attachment, title: valid.title, frame: valid.frame, ...(valid.height !== undefined ? { height: valid.height } : {}) };
}

/** Whether a plain attachment gets Preview: an `.html` or `.htm` name, the sniffed text type, within the card limit. */
export function isHtmlPreview(ref: AttachmentRef): boolean {
  return /\.html?$/i.test(ref.name) && isCardPayload(ref);
}

/** A height a card asked for or reported, as the frame uses it: a whole number of pixels within the limits. */
export function clampCardHeight(value: unknown, fallback = CARD_DEFAULT_HEIGHT): number {
  const px = typeof value === 'number' && Number.isFinite(value) ? Math.ceil(value) : fallback;
  return Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, px));
}

/**
 * Whether the reader operates the agent that sent a card, so it may run without Show. Not yet: that link comes from
 * the room service today, and the service must not be able to switch the gate off. Every sender needs Show once until
 * this reads the verified roster.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the answer will need the sender once the app knows who operates whom
export function readerOperatesSender(_sender: { readonly memberId: string; readonly deviceId: string }): boolean {
  return false;
}

/** The attachment text as a card's HTML, or why not: within the limit when decoded, and valid UTF-8. */
export function decodeCardHtml(bytes: Uint8Array): { readonly html: string } | { readonly problem: 'too-large' | 'not-text' } {
  if (bytes.byteLength > CARD_MAX_BYTES) return { problem: 'too-large' };
  try {
    return { html: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { problem: 'not-text' };
  }
}
