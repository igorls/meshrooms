import type { Block, Inline } from '@domain/markdown';

/**
 * Pure, dependency-free parsers and formatters for rich document viewing:
 * iterative lossless RFC-8259 JSON validation + bounded re-indentation,
 * RFC-4180 CSV & strict TSV parsing (non-padded) + fast sorting,
 * bounded Markdown block slicing, line splitting, and isolated SVG data-URL encoding.
 */

export type JsonTokenKind = 'key' | 'string' | 'number' | 'boolean' | 'null' | 'punct';

export interface JsonToken {
  readonly kind: JsonTokenKind;
  readonly text: string;
}

export type JsonErrorCode =
  | 'unexpectedEnd'
  | 'unexpectedToken'
  | 'expectedColon'
  | 'expectedPropertyName'
  | 'unterminatedString'
  | 'unterminatedEscape'
  | 'unescapedControl'
  | 'invalidEscape'
  | 'invalidUnicodeEscape'
  | 'invalidNumber'
  | 'leadingZero'
  | 'invalidDecimal'
  | 'invalidExponent';

export type JsonViewResult =
  | {
      readonly ok: true;
      readonly formatted: string;
      readonly tokens: readonly JsonToken[];
      readonly lineCount: number;
      /** True when valid JSON exceeded the safe pretty-print depth or size cap and fell back to raw text. */
      readonly prettyCapped: boolean;
    }
  | {
      readonly ok: false;
      readonly errorCode: JsonErrorCode;
      readonly position: number;
      readonly token?: string;
      readonly error: string;
      readonly raw: string;
    };

/** Hard caps to prevent quadratic indent blowup on deeply nested valid JSON. */
export const MAX_PRETTY_JSON_DEPTH = 32;
export const MAX_FORMATTED_JSON_CHARS = 200_000;
/** Above this formatted length, skip per-token DOM spans to keep large JSON responsive. */
const MAX_TOKENIZED_JSON_CHARS = 120_000;

type JsonContainer = 'obj' | 'arr';
type JsonState =
  | 'expect-value'
  | 'expect-arr-first'
  | 'expect-obj-first'
  | 'expect-obj-key'
  | 'expect-colon'
  | 'after-value'
  | 'done';

function isJsonWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/** Formats invisible, control, BOM, and format characters as readable `U+XXXX` code points. */
export function describeJsonChar(ch: string): string {
  const code = ch.charCodeAt(0);
  if (
    code < 0x20 ||
    code === 0x7f ||
    code === 0x00a0 ||
    code === 0xfeff ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029
  ) {
    return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return ch;
}

interface ScanFailure {
  readonly end: -1;
  readonly code: JsonErrorCode;
  readonly position: number;
}

/** Scans an RFC-8259 string literal starting at `start` (pointing at `"`). */
function scanJsonString(source: string, start: number): { readonly end: number } | ScanFailure {
  const len = source.length;
  let i = start + 1;
  while (i < len) {
    const code = source.charCodeAt(i);
    if (code === 0x22) return { end: i + 1 }; // "
    if (code < 0x20) return { end: -1, code: 'unescapedControl', position: i };
    if (code === 0x5c) {
      // \
      i++;
      if (i >= len) return { end: -1, code: 'unterminatedEscape', position: i };
      const esc = source.charCodeAt(i);
      if (
        esc === 0x22 || // "
        esc === 0x5c || // \
        esc === 0x2f || // /
        esc === 0x62 || // b
        esc === 0x66 || // f
        esc === 0x6e || // n
        esc === 0x72 || // r
        esc === 0x74 // t
      ) {
        i++;
        continue;
      }
      if (esc === 0x75) {
        // uXXXX
        if (i + 4 >= len) return { end: -1, code: 'invalidUnicodeEscape', position: i };
        for (let h = 1; h <= 4; h++) {
          if (!isHexDigit(source.charCodeAt(i + h))) {
            return { end: -1, code: 'invalidUnicodeEscape', position: i };
          }
        }
        i += 5;
        continue;
      }
      return { end: -1, code: 'invalidEscape', position: i };
    }
    i++;
  }
  return { end: -1, code: 'unterminatedString', position: start };
}

/** Scans an RFC-8259 number literal starting at `start`, preserving exact source digits. */
function scanJsonNumber(source: string, start: number): { readonly end: number } | ScanFailure {
  const len = source.length;
  let i = start;
  if (source.charCodeAt(i) === 0x2d) i++; // -
  if (i >= len) return { end: -1, code: 'invalidNumber', position: start };

  const first = source.charCodeAt(i);
  if (first === 0x30) {
    i++;
    if (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) {
      return { end: -1, code: 'leadingZero', position: start };
    }
  } else if (first >= 0x31 && first <= 0x39) {
    i++;
    while (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) i++;
  } else {
    return { end: -1, code: 'invalidNumber', position: start };
  }

  if (i < len && source.charCodeAt(i) === 0x2e) {
    // .
    i++;
    if (i >= len || source.charCodeAt(i) < 0x30 || source.charCodeAt(i) > 0x39) {
      return { end: -1, code: 'invalidDecimal', position: start };
    }
    while (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) i++;
  }

  if (i < len && (source.charCodeAt(i) === 0x65 || source.charCodeAt(i) === 0x45)) {
    // e / E
    i++;
    if (i < len && (source.charCodeAt(i) === 0x2b || source.charCodeAt(i) === 0x2d)) i++;
    if (i >= len || source.charCodeAt(i) < 0x30 || source.charCodeAt(i) > 0x39) {
      return { end: -1, code: 'invalidExponent', position: start };
    }
    while (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) i++;
  }

  return { end: i };
}

function formatFallbackJsonError(code: JsonErrorCode, position: number, token?: string): string {
  const pos = String(position);
  switch (code) {
    case 'unexpectedEnd':
      return 'Unexpected end of JSON input';
    case 'unexpectedToken':
      return `Unexpected token '${token ?? ''}' at position ${pos}`;
    case 'expectedColon':
      return `Expected ':' at position ${pos}`;
    case 'expectedPropertyName':
      return `Expected property name at position ${pos}`;
    case 'unterminatedString':
      return 'Unterminated string';
    case 'unterminatedEscape':
      return 'Unterminated string escape';
    case 'unescapedControl':
      return `Unescaped control character at position ${pos}`;
    case 'invalidEscape':
      return `Invalid escape sequence at position ${pos}`;
    case 'invalidUnicodeEscape':
      return `Invalid Unicode escape at position ${pos}`;
    case 'invalidNumber':
      return `Invalid number at position ${pos}`;
    case 'leadingZero':
      return `Leading zero in number at position ${pos}`;
    case 'invalidDecimal':
      return `Invalid decimal number at position ${pos}`;
    case 'invalidExponent':
      return `Invalid exponent in number at position ${pos}`;
  }
}

/**
 * Iterative (non-recursive) RFC-8259 JSON validator and lossless bounded pretty-printer.
 * Preserves exact source tokens (arbitrary-precision integers, large exponents, duplicate keys),
 * never overflows the JS call stack on deep nesting, and caps formatted output so small adversarial
 * inputs cannot blow up memory or freeze the tab.
 */
export function parseJsonView(text: string): JsonViewResult {
  const len = text.length;
  const stack: JsonContainer[] = [];
  let state: JsonState = 'expect-value';
  let i = 0;

  const fmt = { pretty: true, tokenize: true };
  const parts: string[] = [];
  const tokens: JsonToken[] = [];
  let formattedLen = 0;
  let lineCount = 1;

  const disablePretty = () => {
    fmt.pretty = false;
    fmt.tokenize = false;
    parts.length = 0;
    tokens.length = 0;
  };

  const emit = (kind: JsonTokenKind, chunk: string) => {
    if (!fmt.pretty) return;
    formattedLen += chunk.length;
    if (formattedLen > MAX_FORMATTED_JSON_CHARS) {
      disablePretty();
      return;
    }
    parts.push(chunk);
    if (!fmt.tokenize) return;
    if (formattedLen > MAX_TOKENIZED_JSON_CHARS) {
      fmt.tokenize = false;
      tokens.length = 0;
      return;
    }
    if (kind === 'punct') {
      const prev = tokens.at(-1);
      if (prev?.kind === 'punct') {
        tokens[tokens.length - 1] = { kind: 'punct', text: prev.text + chunk };
      } else {
        tokens.push({ kind: 'punct', text: chunk });
      }
    } else {
      tokens.push({ kind, text: chunk });
    }
  };

  const emitNewline = (depth: number) => {
    if (!fmt.pretty) return;
    lineCount++;
    emit('punct', '\n' + '  '.repeat(depth));
  };

  const skipWs = () => {
    while (i < len && isJsonWs(text.charCodeAt(i))) i++;
  };

  const fail = (errorCode: JsonErrorCode, position: number, rawToken?: string): JsonViewResult => {
    const token = rawToken !== undefined ? describeJsonChar(rawToken) : undefined;
    return {
      ok: false,
      errorCode,
      position,
      ...(token !== undefined ? { token } : {}),
      error: formatFallbackJsonError(errorCode, position, token),
      raw: text,
    };
  };

  for (;;) {
    skipWs();
    if (i >= len) {
      if (state === 'done') break;
      return fail('unexpectedEnd', i);
    }

    const code = text.charCodeAt(i);

    if (state === 'done') {
      return fail('unexpectedToken', i, text[i]);
    }

    if (state === 'expect-colon') {
      if (code !== 0x3a) return fail('expectedColon', i);
      i++;
      emit('punct', ': ');
      state = 'expect-value';
      continue;
    }

    if (state === 'after-value') {
      const container = stack[stack.length - 1];
      if (code === 0x2c) {
        // ,
        i++;
        emit('punct', ',');
        emitNewline(stack.length);
        state = container === 'obj' ? 'expect-obj-key' : 'expect-value';
        continue;
      }
      if (container === 'obj' && code === 0x7d) {
        // }
        i++;
        stack.pop();
        emitNewline(stack.length);
        emit('punct', '}');
        state = stack.length === 0 ? 'done' : 'after-value';
        continue;
      }
      if (container === 'arr' && code === 0x5d) {
        // ]
        i++;
        stack.pop();
        emitNewline(stack.length);
        emit('punct', ']');
        state = stack.length === 0 ? 'done' : 'after-value';
        continue;
      }
      return fail('unexpectedToken', i, text[i]);
    }

    if (state === 'expect-obj-first') {
      if (code === 0x7d) {
        i++;
        stack.pop();
        emit('punct', '}');
        state = stack.length === 0 ? 'done' : 'after-value';
        continue;
      }
      emitNewline(stack.length);
      state = 'expect-obj-key';
    }

    if (state === 'expect-obj-key') {
      if (code !== 0x22) return fail('expectedPropertyName', i);
      const scanned = scanJsonString(text, i);
      if ('code' in scanned) return fail(scanned.code, scanned.position);
      emit('key', text.slice(i, scanned.end));
      i = scanned.end;
      state = 'expect-colon';
      continue;
    }

    if (state === 'expect-arr-first') {
      if (code === 0x5d) {
        i++;
        stack.pop();
        emit('punct', ']');
        state = stack.length === 0 ? 'done' : 'after-value';
        continue;
      }
      emitNewline(stack.length);
      state = 'expect-value';
    }

    // state === 'expect-value'
    if (code === 0x7b) {
      // {
      i++;
      stack.push('obj');
      if (fmt.pretty && stack.length > MAX_PRETTY_JSON_DEPTH) disablePretty();
      emit('punct', '{');
      state = 'expect-obj-first';
      continue;
    }

    if (code === 0x5b) {
      // [
      i++;
      stack.push('arr');
      if (fmt.pretty && stack.length > MAX_PRETTY_JSON_DEPTH) disablePretty();
      emit('punct', '[');
      state = 'expect-arr-first';
      continue;
    }

    if (code === 0x22) {
      // "
      const scanned = scanJsonString(text, i);
      if ('code' in scanned) return fail(scanned.code, scanned.position);
      emit('string', text.slice(i, scanned.end));
      i = scanned.end;
      state = stack.length === 0 ? 'done' : 'after-value';
      continue;
    }

    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      const scanned = scanJsonNumber(text, i);
      if ('code' in scanned) return fail(scanned.code, scanned.position);
      emit('number', text.slice(i, scanned.end));
      i = scanned.end;
      state = stack.length === 0 ? 'done' : 'after-value';
      continue;
    }

    if (text.startsWith('true', i)) {
      emit('boolean', 'true');
      i += 4;
      state = stack.length === 0 ? 'done' : 'after-value';
      continue;
    }

    if (text.startsWith('false', i)) {
      emit('boolean', 'false');
      i += 5;
      state = stack.length === 0 ? 'done' : 'after-value';
      continue;
    }

    if (text.startsWith('null', i)) {
      emit('null', 'null');
      i += 4;
      state = stack.length === 0 ? 'done' : 'after-value';
      continue;
    }

    return fail('unexpectedToken', i, text[i]);
  }

  if (!fmt.pretty) {
    return {
      ok: true,
      formatted: text,
      tokens: [],
      lineCount: splitCodeLines(text).length,
      prettyCapped: true,
    };
  }

  const formatted = parts.join('');
  const finalTokens: readonly JsonToken[] = fmt.tokenize ? tokens : [{ kind: 'punct', text: formatted }];
  return { ok: true, formatted, tokens: finalTokens, lineCount, prettyCapped: false };
}

export interface DelimitedTable {
  readonly headers: readonly string[];
  /** Rows retain their natural column length (no padding to widest row); missing cells read as `''`. */
  readonly rows: readonly (readonly string[])[];
  readonly columnCount: number;
}

export type SortDirection = 'asc' | 'desc';

export interface TableSort {
  readonly column: number;
  readonly direction: SortDirection;
}

/**
 * Parses CSV (RFC-4180 quoted fields, embedded delimiters/newlines, escaped `""`) or
 * TSV (IANA tab-separated lines where quotes are literal characters).
 * Never pads ragged rows to the widest row so sparse wide inputs stay O(input length).
 */
export function parseDelimited(text: string, delimiter: ',' | '\t'): DelimitedTable {
  if (!text) return { headers: [], rows: [], columnCount: 0 };

  // Strip UTF-8 BOM when present.
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (!input.trim()) return { headers: [], rows: [], columnCount: 0 };

  if (delimiter === '\t') {
    return parseTsv(input);
  }
  return parseCsv(input);
}

function parseTsv(input: string): DelimitedTable {
  const lines = input.split(/\r\n|\r|\n/);
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) return { headers: [], rows: [], columnCount: 0 };

  const records = lines.map(line => line.split('\t'));
  let columnCount = 0;
  for (const rec of records) {
    if (rec.length > columnCount) columnCount = rec.length;
  }
  return { headers: records[0], rows: records.slice(1), columnCount };
}

function parseCsv(input: string): DelimitedTable {
  const records: { cells: string[]; quoted: boolean }[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let rowQuoted = false;
  const len = input.length;

  for (let i = 0; i < len; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      rowQuoted = true;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < len && input[i + 1] === '\n') {
        i++;
      }
      row.push(field);
      records.push({ cells: row, quoted: rowQuoted });
      row = [];
      field = '';
      fieldStarted = false;
      rowQuoted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  // Commit final record unless the file ended cleanly with a trailing newline.
  if (fieldStarted || row.length > 0) {
    row.push(field);
    records.push({ cells: row, quoted: rowQuoted });
  }

  // Drop trailing unquoted blank lines at EOF, while preserving explicit quoted empty rows ("").
  while (records.length > 0) {
    const last = records[records.length - 1];
    if (!last.quoted && last.cells.length === 1 && last.cells[0] === '') {
      records.pop();
    } else {
      break;
    }
  }

  if (records.length === 0) return { headers: [], rows: [], columnCount: 0 };

  let columnCount = 0;
  for (const rec of records) {
    if (rec.cells.length > columnCount) columnCount = rec.cells.length;
  }

  return {
    headers: records[0].cells,
    rows: records.slice(1).map(rec => rec.cells),
    columnCount,
  };
}

/** Parses a trimmed non-empty string as a finite number when the entire value is numeric. */
function numericValue(trimmed: string): number | null {
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function defaultTextCompare(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : 0;
}

/**
 * Sorts table rows by a column index, placing empty cells last regardless of direction.
 * Precomputes trimmed and numeric keys once per row and reuses the provided comparator
 * (e.g. a cached `Intl.Collator.compare`) so large tables sort in milliseconds.
 */
export function sortDelimitedRows(
  rows: readonly (readonly string[])[],
  sort: TableSort | null,
  compare: (a: string, b: string) => number = defaultTextCompare
): readonly (readonly string[])[] {
  if (!sort || rows.length < 2) return rows;
  const { column, direction } = sort;
  const factor = direction === 'asc' ? 1 : -1;

  const keyed = rows.map((cells, index) => {
    const trimmed = (cells[column] ?? '').trim();
    return { cells, index, trimmed, num: numericValue(trimmed) };
  });

  keyed.sort((a, b) => {
    if (!a.trimmed && !b.trimmed) return a.index - b.index;
    if (!a.trimmed) return 1;
    if (!b.trimmed) return -1;

    if (a.num !== null && b.num !== null) {
      if (a.num !== b.num) return (a.num - b.num) * factor;
      return a.index - b.index;
    }

    const cmp = compare(a.trimmed, b.trimmed);
    return cmp !== 0 ? cmp * factor : a.index - b.index;
  });

  return keyed.map(entry => entry.cells);
}

/** HTML clamps `colspan` at 1,000; split larger sparse-row fillers into valid chunks. */
export const MAX_HTML_COLSPAN = 1_000;

export function colspanChunks(missing: number): readonly number[] {
  if (missing <= 0) return [];
  if (missing <= MAX_HTML_COLSPAN) return [missing];
  const chunks: number[] = [];
  let rem = missing;
  while (rem > MAX_HTML_COLSPAN) {
    chunks.push(MAX_HTML_COLSPAN);
    rem -= MAX_HTML_COLSPAN;
  }
  chunks.push(rem);
  return chunks;
}

/** Splits source text into normalized lines for the line-numbered code viewer. */
export function splitCodeLines(text: string): readonly string[] {
  if (!text) return [];
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  // Avoid an extra trailing blank line when a file ends with a single newline.
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmedTrailing.split('\n');
}

/**
 * Checks that the document's root element is `<svg>` (ignoring leading BOM, whitespace, XML
 * declarations/processing instructions, comments, and DOCTYPE) before rendering an isolated preview.
 */
export function hasSvgRoot(text: string): boolean {
  let s = text.replace(/^\uFEFF/, '').trimStart();
  for (;;) {
    if (s.startsWith('<?')) {
      const end = s.indexOf('?>');
      if (end === -1) return false;
      s = s.slice(end + 2).trimStart();
    } else if (s.startsWith('<!--')) {
      const end = s.indexOf('-->');
      if (end === -1) return false;
      s = s.slice(end + 3).trimStart();
    } else if (/^<!doctype\b/i.test(s)) {
      const openBracket = s.indexOf('[');
      const closeGt = s.indexOf('>');
      if (closeGt === -1) return false;
      if (openBracket !== -1 && openBracket < closeGt) {
        const endSubset = s.indexOf(']>', openBracket);
        if (endSubset === -1) return false;
        s = s.slice(endSubset + 2).trimStart();
      } else {
        s = s.slice(closeGt + 1).trimStart();
      }
    } else {
      break;
    }
  }
  return /^<svg(?=[\s/>])/i.test(s);
}

export interface SlicedMarkdown {
  readonly blocks: readonly Block[];
  readonly shownUnits: number;
  readonly totalUnits: number;
  readonly truncated: boolean;
}

const INLINE_NODES_PER_UNIT = 8;

function countInlineNodes(nodes: readonly Inline[]): number {
  let count = 0;
  for (const node of nodes) {
    count++;
    if (node.type === 'strong' || node.type === 'em' || node.type === 'link') {
      count += countInlineNodes(node.children);
    }
  }
  return count;
}

function inlineUnits(nodes: readonly Inline[]): number {
  return Math.max(1, Math.ceil(countInlineNodes(nodes) / INLINE_NODES_PER_UNIT));
}

function sliceInlineNodes(nodes: readonly Inline[], budgetNodes: number): { nodes: Inline[]; used: number } {
  const out: Inline[] = [];
  let used = 0;
  for (const node of nodes) {
    if (used >= budgetNodes) break;
    const cost =
      node.type === 'strong' || node.type === 'em' || node.type === 'link'
        ? 1 + countInlineNodes(node.children)
        : 1;
    if (used + cost <= budgetNodes) {
      out.push(node);
      used += cost;
      continue;
    }
    const rem = budgetNodes - used;
    if ((node.type === 'strong' || node.type === 'em' || node.type === 'link') && rem > 1) {
      const inner = sliceInlineNodes(node.children, rem - 1);
      if (inner.nodes.length > 0) {
        out.push({ ...node, children: inner.nodes });
        used += 1 + inner.used;
      }
      break;
    }
    if (out.length === 0) {
      out.push(node);
      used += cost;
    }
    break;
  }
  return { nodes: out, used };
}

function listItemUnitCount(item: readonly Block[]): number {
  if (item.length === 0) return 1;
  let total = 0;
  for (const child of item) total += blockUnitCount(child);
  return Math.max(1, total);
}

function tableRowUnitCount(row: readonly (readonly Inline[])[]): number {
  let nodes = 0;
  for (const cell of row) nodes += countInlineNodes(cell);
  return Math.max(1, Math.ceil(nodes / INLINE_NODES_PER_UNIT));
}

function blockUnitCount(block: Block): number {
  switch (block.type) {
    case 'paragraph':
    case 'heading':
      return inlineUnits(block.children);
    case 'list': {
      let total = 0;
      for (const item of block.items) total += listItemUnitCount(item);
      return Math.max(1, total);
    }
    case 'quote': {
      let total = 0;
      for (const child of block.children) total += blockUnitCount(child);
      return Math.max(1, total);
    }
    case 'table': {
      let total = 1;
      for (const row of block.rows) total += tableRowUnitCount(row);
      return total;
    }
    case 'code':
    case 'rule':
      return 1;
  }
}

function sliceBlockList(blocks: readonly Block[], maxUnits: number): { blocks: Block[]; shownUnits: number } {
  const out: Block[] = [];
  let shownUnits = 0;
  for (const block of blocks) {
    if (shownUnits >= maxUnits) break;
    const remaining = maxUnits - shownUnits;
    const cost = blockUnitCount(block);
    if (cost <= remaining) {
      out.push(block);
      shownUnits += cost;
      continue;
    }
    switch (block.type) {
      case 'paragraph':
      case 'heading': {
        const sliced = sliceInlineNodes(block.children, remaining * INLINE_NODES_PER_UNIT);
        out.push({ ...block, children: sliced.nodes });
        shownUnits += Math.min(remaining, Math.max(1, Math.ceil(sliced.used / INLINE_NODES_PER_UNIT)));
        return { blocks: out, shownUnits };
      }
      case 'quote': {
        const sliced = sliceBlockList(block.children, remaining);
        if (sliced.blocks.length > 0) {
          out.push({ ...block, children: sliced.blocks });
          shownUnits += sliced.shownUnits;
        }
        return { blocks: out, shownUnits };
      }
      case 'list': {
        const items: Block[][] = [];
        let listUsed = 0;
        for (const item of block.items) {
          if (listUsed >= remaining) break;
          const itemRem = remaining - listUsed;
          const itemCost = listItemUnitCount(item);
          if (itemCost <= itemRem) {
            items.push(item);
            listUsed += itemCost;
          } else {
            const slicedItem = sliceBlockList(item, itemRem);
            if (slicedItem.blocks.length > 0) {
              items.push(slicedItem.blocks);
              listUsed += slicedItem.shownUnits;
            }
            break;
          }
        }
        if (items.length > 0) {
          out.push({ ...block, items });
          shownUnits += listUsed;
        }
        return { blocks: out, shownUnits };
      }
      case 'table': {
        const rows: Inline[][][] = [];
        let tableUsed = 1;
        for (const row of block.rows) {
          const rowCost = tableRowUnitCount(row);
          if (tableUsed + rowCost > remaining) break;
          rows.push(row);
          tableUsed += rowCost;
        }
        out.push({ ...block, rows });
        shownUnits += tableUsed;
        return { blocks: out, shownUnits };
      }
      case 'code':
      case 'rule':
        out.push(block);
        shownUnits += 1;
        break;
    }
  }
  return { blocks: out, shownUnits };
}

/**
 * Caps rendered Markdown units (blocks, nested list items, quote children, table rows, and dense
 * inline runs) so huge or deeply structured Markdown files open immediately without constructing
 * tens of thousands of DOM nodes in one pass.
 */
export function sliceMarkdownBlocks(blocks: readonly Block[], maxUnits: number): SlicedMarkdown {
  let totalUnits = 0;
  for (const block of blocks) totalUnits += blockUnitCount(block);
  if (totalUnits <= maxUnits) {
    return { blocks, shownUnits: totalUnits, totalUnits, truncated: false };
  }

  const sliced = sliceBlockList(blocks, maxUnits);
  return {
    blocks: sliced.blocks,
    shownUnits: sliced.shownUnits,
    totalUnits,
    truncated: sliced.shownUnits < totalUnits,
  };
}

/**
 * Encodes SVG markup into an opaque-origin `data:image/svg+xml;base64,...` URL for `<img [src]>`.
 * Unlike `blob:` URLs (which inherit the app's origin and can execute scripts if navigated to in a tab),
 * `data:` URLs have an opaque origin and cannot access app storage or IndexedDB.
 */
export function toSvgDataUrl(svgText: string): string {
  const bytes = new TextEncoder().encode(svgText);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}
