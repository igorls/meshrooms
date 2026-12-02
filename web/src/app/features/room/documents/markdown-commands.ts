/**
 * The writing commands of a Markdown document, as pure edits of its text: what to replace (`from`..`to` with `insert`)
 * and where the selection lands after. The editor applies an edit through the browser, so it can be undone like typing.
 */
export type MdCommand =
  | 'heading'
  | 'bold'
  | 'italic'
  | 'code'
  | 'link'
  | 'bullet'
  | 'number'
  | 'task'
  | 'quote'
  | 'codeBlock'
  | 'table'
  | 'rule';

export interface TextEdit {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
  readonly selStart: number;
  readonly selEnd: number;
}

/** Words the commands put in the text: a new table's column names. */
export interface MdWords {
  readonly column: string;
}

const WRAP: Partial<Record<MdCommand, string>> = { bold: '**', italic: '_', code: '`' };
const LIST_PREFIX = /^(\s*)(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const QUOTE_PREFIX = /^(\s*)>[ \t]?/;
const HEADING_PREFIX = /^(#{1,6})[ \t]+/;

/** The command's edit of `text` with `start`..`end` selected. */
export function mdCommand(text: string, start: number, end: number, command: MdCommand, words: MdWords): TextEdit {
  const marker = WRAP[command];
  if (marker) return wrap(text, start, end, marker);
  switch (command) {
    case 'link':
      return link(text, start, end);
    case 'heading':
      return mapLines(text, start, end, line => cycleHeading(line));
    case 'bullet':
    case 'number':
    case 'task':
      return listLines(text, start, end, command);
    case 'quote':
      return quoteLines(text, start, end);
    case 'codeBlock':
      return codeBlock(text, start, end);
    case 'table':
      return insertBlock(text, end, `| ${words.column} | ${words.column} |\n| --- | --- |\n|  |  |`, 2, 2 + words.column.length);
    default:
      return insertBlock(text, end, '---', 3, 3);
  }
}

/** Bold, italic or code: wraps the selection, or unwraps it when it is wrapped already. */
function wrap(text: string, start: number, end: number, marker: string): TextEdit {
  const size = marker.length;
  const selected = text.slice(start, end);
  if (text.slice(start - size, start) === marker && text.slice(end, end + size) === marker) {
    return { from: start - size, to: end + size, insert: selected, selStart: start - size, selEnd: end - size };
  }
  if (selected.length >= size * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(size, -size);
    return { from: start, to: end, insert: inner, selStart: start, selEnd: start + inner.length };
  }
  // Spaces around the selection stay outside the markers: `** word**` isn't bold.
  const lead = selected.length - selected.trimStart().length;
  const trail = selected.length - selected.trimEnd().length;
  const core = selected.trim();
  const insert = `${selected.slice(0, lead)}${marker}${core}${marker}${selected.slice(selected.length - trail)}`;
  const at = start + lead + size;
  return { from: start, to: end, insert, selStart: at, selEnd: at + core.length };
}

/** A link around the selection, with its address selected to type over; on a bare address, the address is the link. */
function link(text: string, start: number, end: number): TextEdit {
  const selected = text.slice(start, end);
  if (/^https?:\/\/\S+$/.test(selected)) {
    const insert = `[](${selected})`;
    return { from: start, to: end, insert, selStart: start + 1, selEnd: start + 1 };
  }
  const insert = `[${selected}](https://)`;
  const urlAt = start + selected.length + 3;
  return selected
    ? { from: start, to: end, insert, selStart: urlAt, selEnd: urlAt + 'https://'.length }
    : { from: start, to: end, insert, selStart: start + 1, selEnd: start + 1 };
}

/** The selected lines' bounds: the line the selection starts on through the one it ends on. */
function lineBounds(text: string, start: number, end: number): { from: number; to: number } {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  // A selection ending at the very start of a line doesn't take that line in.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const next = text.indexOf('\n', last);
  return { from, to: next === -1 ? text.length : next };
}

/** Rewrites each selected line, keeping the selection over the same lines. */
function mapLines(text: string, start: number, end: number, rewrite: (line: string, index: number) => string): TextEdit {
  const { from, to } = lineBounds(text, start, end);
  const lines = text.slice(from, to).split('\n');
  const insert = lines.map(rewrite).join('\n');
  if (start === end) {
    // A caret keeps its place in the line's text, past whatever prefix changed.
    const firstOld = lines[0], firstNew = insert.split('\n')[0];
    const caret = Math.max(from, start + firstNew.length - firstOld.length);
    return { from, to, insert, selStart: caret, selEnd: caret };
  }
  return { from, to, insert, selStart: from, selEnd: from + insert.length };
}

function cycleHeading(line: string): string {
  const match = HEADING_PREFIX.exec(line);
  if (!match) return `# ${line.replace(LIST_PREFIX, '$1').trimStart()}`;
  const level = match[1].length;
  const body = line.slice(match[0].length);
  return level >= 3 ? body : `${'#'.repeat(level + 1)} ${body}`;
}

function listLines(text: string, start: number, end: number, kind: 'bullet' | 'number' | 'task'): TextEdit {
  const { from, to } = lineBounds(text, start, end);
  const lines = text.slice(from, to).split('\n');
  const content = lines.filter(line => line.trim());
  const hasKind = (line: string) => {
    const prefix = LIST_PREFIX.exec(line)?.[0];
    if (!prefix) return false;
    const task = /\[[ xX]\]/.test(prefix), number = /\d/.test(prefix);
    return kind === 'task' ? task : kind === 'number' ? number && !task : !number && !task;
  };
  // Every line already that kind: the command takes the list away.
  const undo = content.length > 0 && content.every(hasKind);
  let n = 0;
  return mapLines(text, start, end, line => {
    if (!line.trim() && content.length > 0) return line;
    const indent = /^\s*/.exec(line)?.[0] ?? '';
    const body = line.replace(LIST_PREFIX, '').replace(/^\s+/, '').replace(HEADING_PREFIX, '');
    if (undo) return `${indent}${body}`;
    n++;
    const marker = kind === 'number' ? `${String(n)}. ` : kind === 'task' ? '- [ ] ' : '- ';
    return `${indent}${marker}${body}`;
  });
}

function quoteLines(text: string, start: number, end: number): TextEdit {
  const { from, to } = lineBounds(text, start, end);
  const lines = text.slice(from, to).split('\n');
  const undo = lines.filter(line => line.trim()).every(line => QUOTE_PREFIX.test(line)) && lines.some(line => line.trim());
  return mapLines(text, start, end, line => (undo ? line.replace(QUOTE_PREFIX, '$1') : `> ${line}`));
}

/** The selected lines in a fenced block; with nothing selected, an empty block to type in. */
function codeBlock(text: string, start: number, end: number): TextEdit {
  if (start === end) return insertBlock(text, start, '```\n\n```', 4, 4);
  const { from, to } = lineBounds(text, start, end);
  const body = text.slice(from, to);
  const before = from > 0 && text[from - 1] !== '\n' ? '\n' : '';
  const insert = `${before}\`\`\`\n${body}\n\`\`\``;
  return { from, to, insert, selStart: from + before.length + 4, selEnd: from + before.length + 4 + body.length };
}

/**
 * A block of its own after the line at `at`: blank lines keep it apart from the text around it. `selStart`..`selEnd`
 * count from the block's start.
 */
function insertBlock(text: string, at: number, block: string, selStart: number, selEnd: number): TextEdit {
  const lineEnd = text.indexOf('\n', at);
  const pos = lineEnd === -1 ? text.length : lineEnd;
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  const onEmptyLine = !text.slice(lineStart, pos).trim();
  const before = onEmptyLine ? (lineStart > 1 && text[lineStart - 2] !== '\n' ? '\n' : '') : '\n\n';
  const after = pos < text.length ? (text.slice(pos, pos + 2) === '\n\n' ? '' : '\n') : '\n';
  const from = onEmptyLine ? lineStart : pos;
  const insert = `${before}${block}${after}`;
  const base = from + before.length;
  return { from, to: pos, insert, selStart: base + selStart, selEnd: base + selEnd };
}

/**
 * Enter at the end of a list item or quote line: the next line continues it (the next number, an open checkbox). On an
 * item with nothing in it, Enter ends the list instead. Undefined where Enter should just break the line.
 */
export function continueBlock(text: string, start: number, end: number): TextEdit | undefined {
  if (start !== end) return undefined;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const line = text.slice(lineStart, start);
  const list = /^(\s*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/.exec(line);
  const quote = list ? null : QUOTE_PREFIX.exec(line);
  const prefix = list?.[0] ?? quote?.[0];
  if (!prefix) return undefined;
  if (!line.slice(prefix.length).trim()) {
    // An empty item ends the list: its marker goes, the line stays.
    const lineEnd = text.indexOf('\n', start);
    const rest = text.slice(start, lineEnd === -1 ? text.length : lineEnd);
    if (rest.trim()) return undefined;
    return { from: lineStart, to: start, insert: '', selStart: lineStart, selEnd: lineStart };
  }
  let next = prefix;
  if (list) {
    const [, indent, bullet, number, delimiter, gap, task] = list;
    const marker = bullet ? bullet : `${String(Number(number) + 1)}${delimiter}`;
    next = `${indent}${marker}${gap}${task ? '[ ] ' : ''}`;
  }
  const insert = `\n${next}`;
  return { from: start, to: end, insert, selStart: start + insert.length, selEnd: start + insert.length };
}

/** Tab and Shift+Tab on list lines: the items move in or out a level. Undefined off a list, so Tab leaves the field. */
export function indentList(text: string, start: number, end: number, out: boolean): TextEdit | undefined {
  const { from, to } = lineBounds(text, start, end);
  const lines = text.slice(from, to).split('\n');
  if (!lines.every(line => !line.trim() || LIST_PREFIX.test(line))) return undefined;
  const insert = lines
    .map(line => (!line.trim() ? line : out ? line.replace(/^( {1,2}|\t)/, '') : `  ${line}`))
    .join('\n');
  if (insert === lines.join('\n')) return undefined;
  const shift = insert.split('\n')[0].length - lines[0].length;
  if (start === end) {
    const caret = Math.max(from, start + shift);
    return { from, to, insert, selStart: caret, selEnd: caret };
  }
  return { from, to, insert, selStart: from, selEnd: from + insert.length };
}

/** Words, for the status line: runs of letters or digits, in any script. */
export function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu)?.length ?? 0;
}

/** The caret's line and column, counting from 1. */
export function caretPosition(text: string, at: number): { line: number; column: number } {
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  return { line, column: at - before.lastIndexOf('\n') };
}

/** Whether a document is Markdown, by its name. */
export function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}
