import { parseMarkdown } from '@domain/markdown';
import {
  MAX_FORMATTED_JSON_CHARS,
  colspanChunks,
  describeJsonChar,
  hasSvgRoot,
  parseDelimited,
  parseJsonView,
  sliceMarkdownBlocks,
  sortDelimitedRows,
  splitCodeLines,
  toSvgDataUrl,
} from './document-formats';
import { defaultDocumentPath, docFormat, docPathParts } from './documents-path';

describe('documents-path', () => {
  it('detects all supported document formats case-insensitively', () => {
    expect(docFormat('notes/plan.md')).toBe('markdown');
    expect(docFormat('README.MARKDOWN')).toBe('markdown');
    expect(docFormat('guide.mdx')).toBe('markdown');
    expect(docFormat('dashboard.html')).toBe('html');
    expect(docFormat('report.HTM')).toBe('html');
    expect(docFormat('metrics.json')).toBe('json');
    expect(docFormat('data.csv')).toBe('csv');
    expect(docFormat('export.tsv')).toBe('tsv');
    expect(docFormat('diagram.svg')).toBe('svg');
    expect(docFormat('notes.txt')).toBe('text');
    expect(docFormat('README')).toBe('text');

    for (const ext of ['ts', 'tsx', 'js', 'jsx', 'py', 'rs', 'go', 'sh', 'yaml', 'yml', 'toml', 'sql', 'css', 'xml']) {
      expect(docFormat(`src/file.${ext}`), ext).toBe('code');
    }
  });

  it('extracts path parts, normalized badge kinds, and tones', () => {
    expect(docPathParts('notes/plan.markdown')).toEqual({
      name: 'plan.markdown',
      folder: 'notes/',
      kind: 'MD',
      extension: 'markdown',
      format: 'markdown',
      tone: 'markdown',
    });
    expect(docPathParts('metrics.json')).toMatchObject({ kind: 'JSON', format: 'json', tone: 'data' });
    expect(docPathParts('dashboard.html')).toMatchObject({ kind: 'HTML', format: 'html', tone: 'web' });
    expect(docPathParts('icon.svg')).toMatchObject({ kind: 'SVG', format: 'svg', tone: 'vector' });
    expect(docPathParts('app.tsx')).toMatchObject({ kind: 'TSX', format: 'code', tone: 'code' });
    expect(docPathParts('plain.txt')).toMatchObject({ kind: 'TXT', format: 'text', tone: 'text' });
  });

  it('defaults extensionless new paths to .md while preserving explicit extensions', () => {
    expect(defaultDocumentPath('plan')).toBe('plan.md');
    expect(defaultDocumentPath(' notes/meeting ')).toBe('notes/meeting.md');
    expect(defaultDocumentPath('dashboard.html')).toBe('dashboard.html');
    expect(defaultDocumentPath('metrics.json')).toBe('metrics.json');
    expect(defaultDocumentPath('data.csv')).toBe('data.csv');
    expect(defaultDocumentPath('notes.txt')).toBe('notes.txt');
    expect(defaultDocumentPath('config.custom')).toBe('config.custom');
    expect(defaultDocumentPath('.env')).toBe('.env');
    expect(defaultDocumentPath('folder/')).toBe('folder/');
    expect(defaultDocumentPath('..')).toBe('..');
    expect(defaultDocumentPath('   ')).toBe('');
  });
});

describe('document-formats', () => {
  describe('parseJsonView', () => {
    it('pretty-prints valid JSON losslessly and classifies tokens', () => {
      const res = parseJsonView('{"name":"Meshrooms","count":42,"active":true,"extra":null}');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.prettyCapped).toBe(false);
      expect(res.formatted).toBe(
        '{\n  "name": "Meshrooms",\n  "count": 42,\n  "active": true,\n  "extra": null\n}'
      );
      expect(res.lineCount).toBe(6);
      expect(res.tokens.filter(t => t.kind === 'key').map(t => t.text)).toEqual([
        '"name"',
        '"count"',
        '"active"',
        '"extra"',
      ]);
      expect(res.tokens.filter(t => t.kind === 'string').map(t => t.text)).toEqual(['"Meshrooms"']);
      expect(res.tokens.filter(t => t.kind === 'number').map(t => t.text)).toEqual(['42']);
      expect(res.tokens.filter(t => t.kind === 'boolean').map(t => t.text)).toEqual(['true']);
      expect(res.tokens.filter(t => t.kind === 'null').map(t => t.text)).toEqual(['null']);
    });

    it('preserves large integers, exponents, trailing decimals, and duplicate keys verbatim', () => {
      const res = parseJsonView('{"id": 12345678901234567890, "big": 1E400, "price": 1.50, "owner": "ada", "owner": "mallory"}');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.formatted).toContain('12345678901234567890');
      expect(res.formatted).toContain('1E400');
      expect(res.formatted).toContain('1.50');
      expect(res.formatted).not.toContain('null');
      expect(res.formatted).toContain('"ada"');
      expect(res.formatted).toContain('"mallory"');
    });

    it('validates deeply nested JSON iteratively without stack overflow or quadratic blowup', () => {
      const deepEmpty = '['.repeat(5000) + ']'.repeat(5000);
      const resEmpty = parseJsonView(deepEmpty);
      expect(resEmpty.ok).toBe(true);
      if (!resEmpty.ok) return;
      expect(resEmpty.prettyCapped).toBe(true);

      const deepLeaves = '['.repeat(3000) + Array(1000).fill('1').join(',') + ']'.repeat(3000);
      const resLeaves = parseJsonView(deepLeaves);
      expect(resLeaves.ok).toBe(true);
      if (!resLeaves.ok) return;
      expect(resLeaves.prettyCapped).toBe(true);
      expect(resLeaves.formatted.length).toBeLessThan(MAX_FORMATTED_JSON_CHARS);
    });

    it('returns structured errors and replaces invisible characters like BOM with U+XXXX', () => {
      for (const bad of ['{"broken": [1, 2,}', '{"a": 01}', '{"a": "unterminated}', '{"a": 1} extra', '   ']) {
        const res = parseJsonView(bad);
        expect(res.ok, bad).toBe(false);
        if (res.ok) continue;
        expect(res.error.length).toBeGreaterThan(0);
        expect(res.raw).toBe(bad);
      }

      const bomRes = parseJsonView('\uFEFF{"a":1}');
      expect(bomRes.ok).toBe(false);
      if (!bomRes.ok) {
        expect(bomRes.errorCode).toBe('unexpectedToken');
        expect(bomRes.token).toBe('U+FEFF');
        expect(bomRes.error).toContain('U+FEFF');
        expect(bomRes.error).not.toContain('\uFEFF');
      }
      expect(describeJsonChar('\u0000')).toBe('U+0000');
    });
  });

  describe('parseDelimited & sortDelimitedRows', () => {
    it('parses RFC-4180 CSV with quoted commas, embedded newlines, escaped quotes, and CRLF', () => {
      const csv = 'Name,Note,Score\r\n"Ada, Lovelace","Line 1\r\nLine ""2""",100\r\nGrace,Fast,20\r\n';
      const table = parseDelimited(csv, ',');
      expect(table.headers).toEqual(['Name', 'Note', 'Score']);
      expect(table.columnCount).toBe(3);
      expect(table.rows).toEqual([
        ['Ada, Lovelace', 'Line 1\r\nLine "2"', '100'],
        ['Grace', 'Fast', '20'],
      ]);
    });

    it('preserves a final quoted empty value in single-column CSV and does not pad sparse wide CSVs', () => {
      expect(parseDelimited('name\nalice\n""\n', ',').rows).toEqual([['alice'], ['']]);

      const ragged = ','.repeat(2999) + '\n' + 'x\n'.repeat(3000);
      const table = parseDelimited(ragged, ',');
      const totalCells = table.rows.reduce((n, row) => n + row.length, 0);
      expect(table.columnCount).toBe(3000);
      expect(totalCells).toBe(3000);
    });

    it('parses TSV strictly on tabs/newlines so unbalanced quotes stay inside their cell', () => {
      const tsv = '\uFEFFname\theight\nbob\t"6 ft\nann\t5 ft\n';
      const table = parseDelimited(tsv, '\t');
      expect(table.headers).toEqual(['name', 'height']);
      expect(table.rows).toEqual([
        ['bob', '"6 ft'],
        ['ann', '5 ft'],
      ]);
    });

    it('sorts numerically and alphabetically with empty cells last', () => {
      const rows = [
        ['b', '10'],
        ['a', '2'],
        ['c', ''],
        ['d', '20'],
      ];
      expect(sortDelimitedRows(rows, { column: 1, direction: 'asc' }).map(r => r[1])).toEqual(['2', '10', '20', '']);
      expect(sortDelimitedRows(rows, { column: 1, direction: 'desc' }).map(r => r[1])).toEqual(['20', '10', '2', '']);
      expect(sortDelimitedRows(rows, { column: 0, direction: 'asc' }).map(r => r[0])).toEqual(['a', 'b', 'c', 'd']);
    });
  });

  describe('splitCodeLines, hasSvgRoot & toSvgDataUrl', () => {
    it('normalizes line endings and trims a single trailing newline', () => {
      expect(splitCodeLines('a\r\nb\nc\n')).toEqual(['a', 'b', 'c']);
      expect(splitCodeLines('')).toEqual([]);
    });

    it('detects SVG roots strictly and encodes opaque-origin base64 data URLs safely (including UTF-8)', () => {
      expect(hasSvgRoot('<svg viewBox="0 0 10 10"></svg>')).toBe(true);
      expect(hasSvgRoot('<?xml version="1.0"?><SVG></SVG>')).toBe(true);
      expect(hasSvgRoot('<!-- header --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><svg/>')).toBe(true);
      expect(hasSvgRoot('<div>not svg</div>')).toBe(false);
      // XHTML wrapper mentioning <svg> is not an SVG root document.
      expect(hasSvgRoot('<html xmlns="http://www.w3.org/1999/xhtml"><body><svg></svg></body></html>')).toBe(false);

      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Olá 🌍</text></svg>';
      const dataUrl = toSvgDataUrl(svg);
      expect(dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true);
      expect(dataUrl.startsWith('blob:')).toBe(false);
    });

    it('splits sparse colspan fillers into chunks of at most 1,000', () => {
      expect(colspanChunks(0)).toEqual([]);
      expect(colspanChunks(49)).toEqual([49]);
      expect(colspanChunks(1000)).toEqual([1000]);
      expect(colspanChunks(1499)).toEqual([1000, 499]);
      expect(colspanChunks(2999)).toEqual([1000, 1000, 999]);
    });

    it('caps flat lists, nested lists, huge quotes, and dense inline paragraphs by rendering-cost units', () => {
      const flat = parseMarkdown('- item\n'.repeat(1_000));
      const slicedFlat = sliceMarkdownBlocks(flat, 400);
      expect(slicedFlat.truncated).toBe(true);
      expect(slicedFlat.totalUnits).toBe(1_000);
      expect(slicedFlat.shownUnits).toBe(400);
      expect(slicedFlat.blocks[0]?.type).toBe('list');
      if (slicedFlat.blocks[0]?.type === 'list') {
        expect(slicedFlat.blocks[0].items.length).toBe(400);
      }

      // Nested list inside a single outer item is counted and sliced.
      const nested = parseMarkdown('- 1\n' + '  - 2\n'.repeat(2_000));
      const slicedNested = sliceMarkdownBlocks(nested, 400);
      expect(slicedNested.truncated).toBe(true);
      expect(slicedNested.totalUnits).toBe(2_001);
      expect(slicedNested.shownUnits).toBe(400);
      expect(slicedNested.blocks[0]?.type).toBe('list');
      if (slicedNested.blocks[0]?.type === 'list') {
        const inner = slicedNested.blocks[0].items[0]?.[1];
        expect(inner?.type).toBe('list');
        if (inner?.type === 'list') expect(inner.items.length).toBe(399);
      }

      // Single blockquote with thousands of paragraphs is counted and sliced.
      const quote = parseMarkdown('> Some words here.\n>\n'.repeat(1_000));
      const slicedQuote = sliceMarkdownBlocks(quote, 400);
      expect(slicedQuote.truncated).toBe(true);
      expect(slicedQuote.shownUnits).toBe(400);
      expect(slicedQuote.blocks[0]?.type).toBe('quote');
      if (slicedQuote.blocks[0]?.type === 'quote') {
        expect(slicedQuote.blocks[0].children.length).toBe(400);
      }

      // Single paragraph with thousands of inline bold spans is counted and sliced.
      const dense = parseMarkdown('a ' + '**b** '.repeat(5_000));
      const slicedDense = sliceMarkdownBlocks(dense, 400);
      expect(slicedDense.truncated).toBe(true);
      expect(slicedDense.shownUnits).toBe(400);
      expect(slicedDense.totalUnits).toBeGreaterThan(1_000);
      expect(slicedDense.blocks[0]?.type).toBe('paragraph');
      if (slicedDense.blocks[0]?.type === 'paragraph') {
        expect(slicedDense.blocks[0].children.length).toBeLessThan(3_200);
      }
    });
  });
});
