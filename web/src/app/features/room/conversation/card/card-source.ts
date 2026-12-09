/**
 * Reading a card's HTML out of its attachment (#407).
 *
 * The app holds a received file as a blob: URL. This reads that one URL and nothing else, which is why the page
 * policy allows `blob:` in `connect-src`. The text it returns goes to the sandboxed frame over a private port; it is
 * never set as HTML in the app's own document and never logged.
 */
import type { AttachmentRef } from '@domain/browser/files';
import { isCardMarkupTooHeavy } from './card-markup';
import { CARD_MAX_BYTES, decodeCardHtml } from './card-model';

export type CardProblem = 'too-large' | 'not-text' | 'too-heavy' | 'unavailable';
export type CardHtml = { readonly html: string } | { readonly problem: CardProblem };

/** The least of `fetch` this needs, so a test can stand in for it. */
export type CardFetch = (url: string) => Promise<{ readonly ok: boolean; blob(): Promise<Blob> }>;

export async function readCardHtml(ref: AttachmentRef, url: string, fetcher: CardFetch): Promise<CardHtml> {
  // The signed size is checked before anything is read; the real size after, since the two can differ.
  if (ref.size > CARD_MAX_BYTES) return { problem: 'too-large' };
  if (!url.startsWith('blob:')) return { problem: 'unavailable' };
  try {
    const response = await fetcher(url);
    if (!response.ok) return { problem: 'unavailable' };
    const blob = await response.blob();
    if (blob.size > CARD_MAX_BYTES) return { problem: 'too-large' };
    const decoded = decodeCardHtml(new Uint8Array(await blob.arrayBuffer()));
    // Read before any frame exists: markup alone can hold the page for seconds once it is laid out (card-markup.ts).
    if ('html' in decoded && isCardMarkupTooHeavy(decoded.html)) return { problem: 'too-heavy' };
    return decoded;
  } catch {
    return { problem: 'unavailable' };
  }
}
