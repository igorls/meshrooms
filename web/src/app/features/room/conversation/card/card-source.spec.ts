import type { AttachmentRef } from '@domain/browser/files';
import { CARD_MAX_BYTES } from './card-model';
import { readCardHtml, type CardFetch } from './card-source';

const ref = (size: number): AttachmentRef => ({ id: 'a1', name: 'card.html', type: 'text/plain', size, sha256: 'f'.repeat(64) });
const serving = (bytes: Uint8Array, ok = true): CardFetch & { calls: string[] } => {
  const calls: string[] = [];
  const fetcher = ((url: string) => {
    calls.push(url);
    return Promise.resolve({ ok, blob: () => Promise.resolve(new Blob([bytes as BlobPart])) });
  }) as CardFetch & { calls: string[] };
  fetcher.calls = calls;
  return fetcher;
};
const text = (value: string) => new TextEncoder().encode(value);

describe('reading a card', () => {
  it('returns the text of the file', async () => {
    const fetcher = serving(text('<p>olá</p>'));
    expect(await readCardHtml(ref(11), 'blob:app/1', fetcher)).toEqual({ html: '<p>olá</p>' });
    expect(fetcher.calls).toEqual(['blob:app/1']);
  });

  it('refuses on the signed size without reading anything', async () => {
    const fetcher = serving(text('x'));
    expect(await readCardHtml(ref(CARD_MAX_BYTES + 1), 'blob:app/1', fetcher)).toEqual({ problem: 'too-large' });
    expect(fetcher.calls).toEqual([]);
  });

  it('refuses a file that is larger than its signed size said, rather than cutting it', async () => {
    const fetcher = serving(new Uint8Array(CARD_MAX_BYTES + 1).fill(0x61));
    expect(await readCardHtml(ref(10), 'blob:app/1', fetcher)).toEqual({ problem: 'too-large' });
  });

  it('refuses bytes that are not UTF-8', async () => {
    expect(await readCardHtml(ref(3), 'blob:app/1', serving(new Uint8Array([0xff, 0xfe, 0x41])))).toEqual({ problem: 'not-text' });
  });

  it('reads only a blob: address', async () => {
    const fetcher = serving(text('x'));
    for (const url of ['https://example.com/card.html', '/files/abc', 'data:text/html,x', '']) {
      expect(await readCardHtml(ref(1), url, fetcher)).toEqual({ problem: 'unavailable' });
    }
    expect(fetcher.calls).toEqual([]);
  });

  it('reports a failed read as unavailable', async () => {
    expect(await readCardHtml(ref(1), 'blob:app/1', serving(text('x'), false))).toEqual({ problem: 'unavailable' });
    const failing: CardFetch = () => Promise.reject(new Error('gone'));
    expect(await readCardHtml(ref(1), 'blob:app/1', failing)).toEqual({ problem: 'unavailable' });
  });

  it('reads a dashboard table with nested cell content and an implicit row group', async () => {
    const cells = '<td><div><div><small>Active</small><small>Today</small></div></div></td>'.repeat(2);
    const table = '<table>' + ('<tr>' + cells + '</tr>').repeat(5) + '</table>';
    const html = '<main><section><div><div>' + table + '</div></div></section></main>';
    const data = text(html);
    const card = await readCardHtml(ref(data.length), 'blob:app/1', serving(data));
    expect('problem' in card ? card.problem : 'ok').toBe('ok');
  });

  it('refuses markup with more elements, or deeper nesting, than a card may have', async () => {
    const many = text('<p>x</p>'.repeat(20_000));
    expect(await readCardHtml(ref(many.byteLength), 'blob:app/1', serving(many))).toEqual({ problem: 'too-heavy' });
    const deep = text('<div>'.repeat(5000));
    expect(await readCardHtml(ref(deep.byteLength), 'blob:app/1', serving(deep))).toEqual({ problem: 'too-heavy' });
  });
});
