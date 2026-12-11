import { graphemes, stringWidth } from "./width";

/**
 * Zero-dep markdown → styled-span renderer for terminal transcripts.
 *
 * Parses the subset of markdown LLMs actually emit (headings, bullets,
 * ordered lists, blockquotes, fenced code, inline bold/italic/code, links,
 * tables, rules) into per-line span arrays. Renderers map each tone onto
 * their own styling primitives (SGR codes for the screen renderer, cell
 * styles for the inline viewport) so width math always runs on plain text.
 */

export type MarkdownTone =
  | "text"
  | "strong"
  | "em"
  | "strong-em"
  | "code"
  | "codeblock"
  | "heading"
  | "bullet"
  | "quote"
  | "link"
  | "dim"
  | "rule";

export interface MarkdownSpan {
  readonly text: string;
  readonly tone: MarkdownTone;
}

export type MarkdownLine = readonly MarkdownSpan[];

const BULLET_PATTERN = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_PATTERN = /^(\s*)(\d{1,3})[.)]\s+(.*)$/;
const HEADING_PATTERN = /^(#{1,6})\s+(.*)$/;
const RULE_PATTERN = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const FENCE_PATTERN = /^\s*(?:```|~~~)/;

/** True when the text contains markup worth the parse; plain prose passes through untouched. */
export function looksLikeMarkdown(source: string): boolean {
  // A link or an image alone is Markdown too: `[label](url)`, `![alt](url)`.
  return /(^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d{1,3}[.)]\s|>\s|```|\|)|\*\*|`[^`]|\[[^\]\n]*\]\([^)\s]+\)/.test(source);
}

/** Render markdown into wrapped span lines that fit `width` columns. */
export function renderMarkdown(source: string, width: number): readonly MarkdownLine[] {
  const safeWidth = Math.max(8, width);
  const out: MarkdownLine[] = [];
  let inFence = false;
  let tableRows: string[] = [];

  const flushTable = (): void => {
    if (tableRows.length === 0) return;
    out.push(...renderTableBlock(tableRows, safeWidth));
    tableRows = [];
  };

  for (const rawLine of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE_PATTERN.test(rawLine)) {
      flushTable();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      for (const chunk of hardWrap(rawLine || " ", safeWidth - 2)) {
        out.push([{ text: `  ${chunk}`, tone: "codeblock" }]);
      }
      continue;
    }

    if (rawLine.trimStart().startsWith("|")) {
      tableRows.push(rawLine.trim());
      continue;
    }
    flushTable();

    if (!rawLine.trim()) {
      out.push([]);
      continue;
    }

    if (RULE_PATTERN.test(rawLine)) {
      out.push([{ text: "─".repeat(Math.min(safeWidth, 32)), tone: "rule" }]);
      continue;
    }

    const heading = HEADING_PATTERN.exec(rawLine);
    if (heading?.[2] !== undefined) {
      const text = stripInlineMarkup(heading[2].trim());
      for (const line of wrapSpans([{ text, tone: "heading" }], safeWidth, 0)) out.push(line);
      continue;
    }

    const quoted = /^\s*>\s?(.*)$/.exec(rawLine);
    if (quoted) {
      const spans = parseInline(quoted[1] ?? "");
      for (const line of wrapSpans(spans, safeWidth - 2, 0)) {
        out.push([{ text: "│ ", tone: "quote" }, ...line.map((span) => ({ ...span, tone: quoteTone(span.tone) }))]);
      }
      continue;
    }

    const bullet = BULLET_PATTERN.exec(rawLine);
    if (bullet) {
      pushListItem(out, `${bullet[1] ?? ""}• `, bullet[2] ?? "", safeWidth);
      continue;
    }

    const ordered = ORDERED_PATTERN.exec(rawLine);
    if (ordered) {
      pushListItem(out, `${ordered[1] ?? ""}${ordered[2]}. `, ordered[3] ?? "", safeWidth);
      continue;
    }

    for (const line of wrapSpans(parseInline(rawLine), safeWidth, 0)) out.push(line);
  }
  flushTable();

  while (out.length > 0 && out.at(-1)?.length === 0) out.pop();
  return out;
}

const TABLE_SEPARATOR_CELL = /^:?-{2,}:?$/;

/** Render a block of `|`-delimited rows as an aligned table. */
function renderTableBlock(rows: readonly string[], width: number): MarkdownLine[] {
  const parsed = rows.map(parseTableRow).filter((cells) => cells.length > 0);
  const isSeparatorRow = (cells: readonly string[]): boolean =>
    cells.every((cell) => TABLE_SEPARATOR_CELL.test(cell) || cell === "");
  const hasHeader = parsed.length > 1 && isSeparatorRow(parsed[1] ?? []);
  const body = parsed.filter((cells) => !isSeparatorRow(cells));
  if (body.length === 0) return [];

  const columnCount = Math.max(...body.map((cells) => cells.length));
  const cellSpans = body.map((cells) =>
    Array.from({ length: columnCount }, (_, index) => parseInline(cells[index] ?? "")),
  );

  const widths = Array.from({ length: columnCount }, () => 1);
  for (const cells of cellSpans) {
    cells.forEach((spans, index) => {
      widths[index] = Math.max(widths[index] ?? 1, stringWidth(spansText(spans)));
    });
  }

  // Shrink the widest columns until the table fits (floor 4 cols per cell).
  const separatorWidth = 3; // " │ "
  const fixed = separatorWidth * (columnCount - 1);
  let total = widths.reduce((sum, value) => sum + value, 0) + fixed;
  while (total > width) {
    const widest = widths.indexOf(Math.max(...widths));
    if ((widths[widest] ?? 0) <= 4) break;
    widths[widest] = (widths[widest] ?? 1) - 1;
    total--;
  }

  const lines: MarkdownLine[] = [];
  cellSpans.forEach((cells, rowIndex) => {
    const isHeaderCell = hasHeader && rowIndex === 0;
    // A cell wider than its column wraps inside it, so the row takes as many
    // lines as its tallest cell. Text is never cut off: a table is read, not skimmed.
    const wrapped = cells.map((cell, columnIndex) => {
      const cellWidth = widths[columnIndex] ?? 1;
      return stringWidth(spansText(cell)) > cellWidth ? wrapSpans(cell, cellWidth, 0) : [cell];
    });
    const height = Math.max(1, ...wrapped.map((cellLines) => cellLines.length));
    for (let lineIndex = 0; lineIndex < height; lineIndex++) {
      const spans: MarkdownSpan[] = [];
      wrapped.forEach((cellLines, columnIndex) => {
        spans.push(...fitCellSpans(cellLines[lineIndex] ?? [], widths[columnIndex] ?? 1, isHeaderCell));
        if (columnIndex < columnCount - 1) spans.push({ text: " │ ", tone: "dim" });
      });
      lines.push(trimLine(spans));
    }
    if (hasHeader && rowIndex === 0) {
      lines.push([{ text: widths.map((value) => "─".repeat(value)).join("─┼─"), tone: "dim" }]);
    }
  });
  return lines;
}

function parseTableRow(row: string): string[] {
  const trimmed = row.replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/** Clip a cell's spans to `width` columns and pad to exactly that width. */
function fitCellSpans(spans: readonly MarkdownSpan[], width: number, header: boolean): MarkdownSpan[] {
  const out: MarkdownSpan[] = [];
  let used = 0;
  for (const span of spans) {
    if (used >= width) break;
    let text = span.text;
    if (used + stringWidth(text) > width) {
      text = clipCell(text, width - used - 1) + "…";
    }
    out.push({ text, tone: header && span.tone === "text" ? "strong" : span.tone });
    used += stringWidth(text);
  }
  if (used < width) out.push({ text: " ".repeat(width - used), tone: "text" });
  return out;
}

function clipCell(text: string, width: number): string {
  let result = "";
  let used = 0;
  for (const item of graphemes(text)) {
    if (used + item.width > Math.max(0, width)) break;
    result += item.segment;
    used += item.width;
  }
  return result;
}

function spansText(spans: readonly MarkdownSpan[]): string {
  return spans.map((span) => span.text).join("");
}

function pushListItem(out: MarkdownLine[], marker: string, body: string, width: number): void {
  const markerWidth = stringWidth(marker);
  const wrapped = wrapSpans(parseInline(body), Math.max(8, width - markerWidth), 0);
  wrapped.forEach((line, index) => {
    const prefix: MarkdownSpan = {
      text: index === 0 ? marker : " ".repeat(markerWidth),
      tone: index === 0 ? "bullet" : "text",
    };
    out.push([prefix, ...line]);
  });
  if (wrapped.length === 0) out.push([{ text: marker, tone: "bullet" }]);
}

function quoteTone(tone: MarkdownTone): MarkdownTone {
  return tone === "text" ? "quote" : tone;
}

/** Parse inline markup (bold, italic, code, links) into spans. */
export function parseInline(text: string): MarkdownSpan[] {
  const spans: MarkdownSpan[] = [];
  let rest = text;

  const patterns: readonly { readonly regex: RegExp; readonly build: (match: RegExpExecArray) => MarkdownSpan[] }[] = [
    { regex: /`([^`]+)`/, build: (m) => [{ text: m[1] ?? "", tone: "code" }] },
    { regex: /\*\*\*([^*]+)\*\*\*/, build: (m) => [{ text: m[1] ?? "", tone: "strong-em" }] },
    // Emphasis may wrap inline code or a link: parse the inside and keep those tones.
    { regex: /\*\*([^*]+)\*\*/, build: (m) => nestedSpans(m[1] ?? "", "strong") },
    { regex: /\*([^*\s][^*]*)\*/, build: (m) => nestedSpans(m[1] ?? "", "em") },
    {
      // An image cannot be drawn in a terminal: its description and address stand in for it.
      regex: /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/,
      build: (m) => [
        { text: `🖼 ${(m[1] ?? "").trim() || "image"}`, tone: "link" },
        { text: ` (${m[2] ?? ""})`, tone: "dim" },
      ],
    },
    {
      regex: /\[([^\]]+)\]\(([^)\s]+)\)/,
      build: (m) => {
        const label = m[1] ?? "";
        const url = m[2] ?? "";
        if (!url || url === label) return [{ text: label, tone: "link" }];
        return [
          { text: label, tone: "link" },
          { text: ` (${url})`, tone: "dim" },
        ];
      },
    },
  ];

  while (rest.length > 0) {
    let earliest: { index: number; length: number; spans: MarkdownSpan[] } | null = null;
    for (const { regex, build } of patterns) {
      const match = regex.exec(rest);
      if (!match) continue;
      if (!earliest || match.index < earliest.index) {
        earliest = { index: match.index, length: match[0].length, spans: build(match) };
      }
    }
    if (!earliest) {
      spans.push({ text: rest, tone: "text" });
      break;
    }
    if (earliest.index > 0) spans.push({ text: rest.slice(0, earliest.index), tone: "text" });
    spans.push(...earliest.spans);
    rest = rest.slice(earliest.index + earliest.length);
  }

  return spans.filter((span) => span.text.length > 0);
}

function nestedSpans(inner: string, tone: "strong" | "em"): MarkdownSpan[] {
  if (!/[`[]/.test(inner)) return [{ text: inner, tone }];
  return parseInline(inner).map((span) => (span.tone === "text" ? { text: span.text, tone } : span));
}

function stripInlineMarkup(text: string): string {
  return parseInline(text)
    .map((span) => span.text)
    .join("");
}

/** Greedy word-wrap across spans, preserving each word's tone. */
export function wrapSpans(spans: readonly MarkdownSpan[], width: number, hangingIndent: number): MarkdownLine[] {
  const safeWidth = Math.max(4, width);
  const lines: MarkdownSpan[][] = [];
  let current: MarkdownSpan[] = [];
  let used = 0;

  const flush = (): void => {
    lines.push(trimLine(current));
    current = [];
    used = lines.length > 0 && hangingIndent > 0 ? hangingIndent : 0;
    if (hangingIndent > 0) current.push({ text: " ".repeat(hangingIndent), tone: "text" });
  };

  const append = (text: string, tone: MarkdownTone): void => {
    const last = current.at(-1);
    if (last && last.tone === tone) {
      current[current.length - 1] = { text: last.text + text, tone };
    } else {
      current.push({ text, tone });
    }
    used += stringWidth(text);
  };

  for (const span of spans) {
    for (const token of span.text.split(/(\s+)/)) {
      if (!token) continue;
      const tokenWidth = stringWidth(token);
      if (/^\s+$/.test(token)) {
        if (used > 0 && used + tokenWidth <= safeWidth) append(token, span.tone);
        continue;
      }
      if (used + tokenWidth > safeWidth && used > 0) flush();
      if (tokenWidth > safeWidth) {
        for (const chunk of hardWrap(token, safeWidth)) {
          if (used > 0) flush();
          append(chunk, span.tone);
        }
        continue;
      }
      append(token, span.tone);
    }
  }
  if (current.some((span) => span.text.trim().length > 0)) lines.push(trimLine(current));
  return lines;
}

function trimLine(line: MarkdownSpan[]): MarkdownSpan[] {
  const result = [...line];
  while (result.length > 0) {
    const last = result.at(-1);
    if (!last) break;
    const trimmed = last.text.replace(/\s+$/, "");
    if (trimmed.length === last.text.length) break;
    if (trimmed.length === 0) {
      result.pop();
      continue;
    }
    result[result.length - 1] = { text: trimmed, tone: last.tone };
    break;
  }
  return result;
}

function hardWrap(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const chunks: string[] = [];
  let current = "";
  let used = 0;
  for (const item of graphemes(text)) {
    if (used + item.width > safeWidth && current) {
      chunks.push(current);
      current = "";
      used = 0;
    }
    current += item.segment;
    used += item.width;
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [""];
}

/** Flatten span lines back to plain text (for tests and width assertions). */
export function spanLineText(line: MarkdownLine): string {
  return line.map((span) => span.text).join("");
}
