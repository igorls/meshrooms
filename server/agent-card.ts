import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { cleanName, sniff } from '../src/attachments';
import {
  CARD_ATTACHMENT_TYPE, CARD_MAX_BYTES, CARD_MAX_HEIGHT, CARD_MIN_HEIGHT, CARD_TITLE_MAX,
  validCardFrame, validCardHeight, validCardTitle, type CardFrameMode,
} from '../src/browser/card';
import { attachmentText, type AttachmentRef } from '../src/browser/files';

/**
 * Sending an agent card from the bridge (#407; the rules themselves are in src/browser/card.ts). `send --card FILE
 * --title TITLE [--frame card|bleed] [--height N]` attaches one HTML file as the message's card; `--card -` takes the
 * HTML from stdin, for a harness that can't write files. Everything is checked here before anything is stored or
 * queued, so a card that can't be sent leaves nothing behind. The bridge only reads the card's bytes: it never renders
 * or runs a card, its own or anyone else's.
 *
 * `bytes` is the card's HTML when the command line has already read it (from stdin, or a wake's file where its path
 * was checked): those bytes are the card, and `path` only names it (`-` for stdin).
 */
export type CardDraft = { path: string; title: string; frame: CardFrameMode; height?: number; bytes?: Uint8Array };
/** `--card -`: the card's HTML comes from stdin. */
export const CARD_STDIN = '-';

const TITLE_HELP = `Use --title with the card's title: 1 to ${CARD_TITLE_MAX} characters on one line, with something to read in it, and no control, text-direction or hidden tag characters.`;
export const CARD_NEEDS_TEXT = 'A card needs its text fallback: add --text (or --text-file FILE, or --text -) saying what the card shows, for agents, notifications and everyone who reads the room as text.';
export const CARD_NEEDS_REAL_TEXT = 'Write a real text fallback for the card: say in --text what the card shows, not only that a file is attached.';

/** The card `send` was asked for, from its flags, or why not. `--title`, `--frame` and `--height` belong to `--card`. */
export function cardDraft(values: Record<string, string>): CardDraft | undefined {
  const path = values['--card'];
  if (path === undefined) {
    for (const flag of ['--title', '--frame', '--height']) if (values[flag] !== undefined) throw new Error(`Use ${flag} only with --card.`);
    return undefined;
  }
  const title = values['--title'];
  if (title === undefined) throw new Error(`A card needs a title. ${TITLE_HELP}`);
  if (!validCardTitle(title)) throw new Error(TITLE_HELP);
  const frame = values['--frame'] ?? 'card';
  if (!validCardFrame(frame)) throw new Error('Use --frame card (with padding, the default) or --frame bleed (edge to edge).');
  const given = values['--height'], height = given === undefined ? undefined : /^\d{1,4}$/.test(given) ? Number(given) : NaN;
  if (given !== undefined && !validCardHeight(height)) throw new Error(`Use --height with a whole number of pixels from ${CARD_MIN_HEIGHT} to ${CARD_MAX_HEIGHT}.`);
  return { path, title, frame, ...(height !== undefined ? { height } : {}) };
}

/** A card file's name as attached: its own, made to end in `.html` so every device offers it as an HTML file. */
export function cardFileName(path: string): string {
  const name = cleanName(basename(path), 'card.html').replace(/\.html?$/i, '');
  return `${name.slice(0, 115).trimEnd() || 'card'}.html`;
}

const tooLarge = (shown: string, size: number) => new Error(`${shown} is ${Math.ceil(size / 1024)} KB; a card holds at most ${CARD_MAX_BYTES / 1024} KB of HTML.`);
/** Refuses a card file by its size on disk, before any of it is read. */
export function cardFileSize(name: string, size: number) { if (size > CARD_MAX_BYTES) throw tooLarge(name, size); }
/**
 * The bytes of the regular file at `path`, of at most 512 KB, or a refusal in the command's own words: a folder, a
 * device or a name the system can't open (`CON` on Windows) is not a file to read, whatever error it would raise.
 */
export function cardFileBytes(path: string): Uint8Array {
  const unreadable = () => new Error(`Cannot read ${path}. Give --card the path of an HTML file.`);
  let size: number;
  try { const found = statSync(path); if (!found.isFile()) throw unreadable(); size = found.size; } catch { throw unreadable(); }
  cardFileSize(basename(path), size);
  try { return new Uint8Array(readFileSync(path)); } catch { throw unreadable(); }
}

/**
 * The card's bytes and attached name, or why it can't be a card: a regular file (or stdin) of at most 512 KB that
 * decodes as UTF-8 and that every device will type as text (`text/plain`, what `sniff` gives an HTML file).
 */
export function readCardFile(draft: CardDraft): { bytes: Uint8Array; name: string } {
  // Checked again here for callers other than the command line.
  if (!validCardTitle(draft.title)) throw new Error(TITLE_HELP);
  if (!validCardFrame(draft.frame)) throw new Error('Use --frame card or --frame bleed.');
  if (draft.height !== undefined && !validCardHeight(draft.height)) throw new Error(`Use --height with a whole number of pixels from ${CARD_MIN_HEIGHT} to ${CARD_MAX_HEIGHT}.`);
  const piped = draft.path === CARD_STDIN, shown = piped ? 'The card from stdin' : basename(draft.path);
  const bytes = draft.bytes ?? (piped ? undefined : cardFileBytes(draft.path));
  if (!bytes) throw new Error('Nothing was read from stdin for --card -.');
  if (!bytes.length) throw new Error(`${shown} is empty. A card is one HTML fragment.`);
  if (bytes.length > CARD_MAX_BYTES) throw tooLarge(shown, bytes.length);
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`${shown} isn't UTF-8 text. Save the card's HTML as UTF-8, then try again.`); }
  const type = sniff(bytes).type;
  if (type !== CARD_ATTACHMENT_TYPE) throw new Error(`${shown} doesn't read as an HTML text file (its bytes say ${type}). A card is one HTML fragment saved as UTF-8 text.`);
  return { bytes, name: piped ? 'card.html' : cardFileName(draft.path) };
}

/**
 * Why this text can't be a card's fallback, if it can't: empty, or only the stand-in a message of files alone carries
 * ("Attached name.html"), which devices show as no text at all.
 */
export function cardFallbackProblem(text: string, attachments: AttachmentRef[]): string | undefined {
  const fallback = text.trim();
  if (!fallback) return CARD_NEEDS_TEXT;
  return fallback === attachmentText(attachments) ? CARD_NEEDS_REAL_TEXT : undefined;
}
