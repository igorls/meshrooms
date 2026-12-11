/**
 * Pure styled-line primitives, markdown/code block rendering, and composer wrapping.
 */

import { highlightCode } from "./highlight";
import { looksLikeMarkdown, renderMarkdown, type MarkdownTone } from "./markdown";
import type { Rgb, Style, Tone } from "./theme";
import { graphemes, stringWidth } from "./width";

export interface Seg {
  readonly text: string;
  readonly style?: Style;
  /** Action id run when the segment is clicked. */
  readonly hit?: string;
  /** Target for an OSC 8 hyperlink. */
  readonly link?: string;
}

export type Line = readonly Seg[];

export interface ViewTheme {
  readonly color: boolean;
  readonly rich: boolean;
  readonly light?: boolean;
  brand(position: number): Rgb;
}

export const seg = (text: string, style?: Style, hit?: string, link?: string): Seg => ({
  text,
  ...(style ? { style } : {}),
  ...(hit ? { hit } : {}),
  ...(link ? { link } : {}),
});

export const EMPTY_LINE: Line = [];

export function lineWidth(line: Line): number {
  let total = 0;
  for (const part of line) total += stringWidth(part.text);
  return total;
}

export function lineText(line: Line): string {
  return line.map((part) => part.text).join("");
}

/** Cut `text` to `width` cells, ending in an ellipsis when something was dropped. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  const target = Math.max(0, width - 1);
  let result = "";
  let used = 0;
  for (const item of graphemes(text)) {
    if (used + item.width > target) break;
    result += item.segment;
    used += item.width;
  }
  return `${result}…`;
}

/** Take the cells in `[from, to)` of a line, keeping every segment's style and hit. */
export function sliceLine(line: Line, from: number, to: number): Seg[] {
  const out: Seg[] = [];
  let column = 0;
  for (const part of line) {
    const width = stringWidth(part.text);
    if (column + width <= from || column >= to) {
      column += width;
      continue;
    }
    if (column >= from && column + width <= to) {
      out.push(part);
      column += width;
      continue;
    }
    let text = "";
    for (const item of graphemes(part.text)) {
      if (column >= from && column + item.width <= to) text += item.segment;
      column += item.width;
    }
    if (text) out.push({ ...part, text });
  }
  return out;
}

/** Clip to `width` cells and pad the remainder, so the row is exactly `width` wide. */
export function fitLine(line: Line, width: number, fill?: Style): Seg[] {
  const current = lineWidth(line);
  if (current <= width) {
    const out = [...line];
    const gap = width - current;
    if (gap > 0) out.push(seg(" ".repeat(gap), fill));
    return out;
  }
  const clipped = sliceLine(line, 0, width);
  const gap = width - lineWidth(clipped);
  if (gap > 0) clipped.push(seg(" ".repeat(gap), fill));
  return clipped;
}

/** Left content, right content, and fill between them. The left side gives way first. */
export function spread(left: Line, right: Line, width: number, fill?: Style): Seg[] {
  const rightWidth = lineWidth(right);
  if (rightWidth === 0 || rightWidth + 2 > width) return fitLine(left, width, fill);
  const leftRoom = width - rightWidth - 1;
  const leftW = lineWidth(left);
  const clipped = leftW > leftRoom ? sliceLine(left, 0, leftRoom) : left;
  const clippedW = leftW > leftRoom ? lineWidth(clipped) : leftW;
  const gap = width - clippedW - rightWidth;
  return [...clipped, seg(" ".repeat(Math.max(0, gap)), fill), ...right];
}

/** Width-aware word wrap. Long words are broken; blank lines are kept. */
export function wrapPlain(text: string, width: number): string[] {
  const limit = Math.max(1, width);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph) {
      out.push("");
      continue;
    }
    let current = "";
    let used = 0;
    const flush = (): void => {
      out.push(current.replace(/\s+$/, ""));
      current = "";
      used = 0;
    };
    for (const token of paragraph.split(/(\s+)/)) {
      if (!token) continue;
      const tokenWidth = stringWidth(token);
      if (/^\s+$/.test(token)) {
        if (used > 0 && used + tokenWidth <= limit) {
          current += token;
          used += tokenWidth;
        } else if (used === 0 && out.length > 0 && current === "") {
          // Drop leading whitespace on wrapped continuation.
        } else if (used === 0) {
          current += token;
          used += tokenWidth;
        }
        continue;
      }
      if (used + tokenWidth > limit && used > 0) flush();
      if (tokenWidth > limit) {
        for (const item of graphemes(token)) {
          if (used + item.width > limit && used > 0) flush();
          current += item.segment;
          used += item.width;
        }
        continue;
      }
      current += token;
      used += tokenWidth;
    }
    out.push(current.replace(/\s+$/, ""));
  }
  return out;
}

// ── Markdown & code blocks ──────────────────────────────────────────────────

export type MarkdownBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly language: string; readonly code: string };

/** Split prose and fenced code so code gets its own styled card. */
export function splitMarkdownBlocks(source: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let prose: string[] = [];
  let code: string[] | null = null;
  let fence = "";
  let language = "";
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (code === null) {
      const open = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line);
      if (open) {
        if (prose.join("\n").trim()) blocks.push({ type: "text", text: prose.join("\n") });
        prose = [];
        code = [];
        fence = (open[1] ?? "```").slice(0, 3);
        language = open[2] ?? "";
        continue;
      }
      prose.push(line);
      continue;
    }
    if (line.trim().startsWith(fence) && line.trim().replace(/[`~]/g, "") === "") {
      blocks.push({ type: "code", language, code: code.join("\n") });
      code = null;
      continue;
    }
    code.push(line);
  }
  if (code !== null) blocks.push({ type: "code", language, code: code.join("\n") });
  else if (prose.join("\n").trim()) blocks.push({ type: "text", text: prose.join("\n") });
  return blocks;
}

export function codeBlockText(source: string, index: number): string | undefined {
  let seen = 0;
  for (const block of splitMarkdownBlocks(source)) {
    if (block.type !== "code") continue;
    if (seen === index) return block.code;
    seen += 1;
  }
  return undefined;
}

function markdownStyle(tone: MarkdownTone, theme: ViewTheme): Style | undefined {
  switch (tone) {
    case "strong":
      return { bold: true, fg: "strong" };
    case "em":
      return { italic: true };
    case "strong-em":
      return { bold: true, italic: true, fg: "strong" };
    case "code":
      return theme.rich ? { fg: "accent", bg: "surface" } : { fg: "accent" };
    case "link":
      return { fg: "accentSoft", underline: true };
    case "codeblock":
      return { fg: "muted" };
    case "heading":
      return { bold: true, fg: "accent" };
    case "bullet":
      return { fg: "accent" };
    case "quote":
      return { fg: "muted", italic: true };
    case "dim":
    case "rule":
      return { fg: "faint" };
    default:
      return undefined;
  }
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/g;

/** Make bare URLs clickable: an OSC 8 link for the terminal and a hit for the pointer. */
export function linkify(line: Line): Line {
  if (!line.some((part) => part.text.includes("://"))) return line;
  const out: Seg[] = [];
  for (const part of line) {
    if (part.hit || !part.text.includes("://")) {
      out.push(part);
      continue;
    }
    let last = 0;
    for (const match of part.text.matchAll(URL_PATTERN)) {
      const url = match[0].replace(/[.,;:!?]+$/, "");
      const start = match.index;
      if (start > last) out.push({ ...part, text: part.text.slice(last, start) });
      out.push({
        text: url,
        style: { ...part.style, fg: "accentSoft", underline: true },
        hit: `open:${url}`,
        link: url,
      });
      last = start + url.length;
    }
    if (last < part.text.length) out.push({ ...part, text: part.text.slice(last) });
  }
  return out;
}

export function renderProse(text: string, width: number, theme: ViewTheme, indentCols = 2): Line[] {
  const indent = indentCols > 0 ? [seg(" ".repeat(indentCols))] : [];
  const innerWidth = Math.max(8, width - indentCols);
  if (!looksLikeMarkdown(text)) {
    return wrapPlain(text.replace(/^\n+|\n+$/g, ""), innerWidth).map((row) => linkify([...indent, seg(row)]));
  }
  return renderMarkdown(text, innerWidth).map((line) =>
    linkify([...indent, ...line.map((span) => seg(span.text, markdownStyle(span.tone, theme)))]),
  );
}

export function renderCodeBlock(
  block: { readonly language: string; readonly code: string },
  hit: string,
  width: number,
  theme: ViewTheme,
  indentCols = 2,
): Line[] {
  const indent = indentCols > 0 ? [seg(" ".repeat(indentCols))] : [];
  const label = block.language || "code";
  const boxWidth = Math.max(12, width - indentCols);
  const inner = Math.max(8, boxWidth - 2);
  const tokensPerLine = highlightCode(block.code, block.language);
  const lines: Line[] = [];

  if (theme.rich) {
    const head: Style = { bg: "surfaceHi" };
    lines.push([
      ...indent,
      ...spread(
        [seg(` ${truncate(label, Math.max(4, inner - 10))}`, { fg: "muted", bg: "surfaceHi" })],
        [seg(" copy ", { fg: "accentSoft", bg: "surfaceHi" }, hit)],
        inner + 2,
        head,
      ),
    ]);
    for (const tokens of tokensPerLine) {
      for (const row of wrapTokens(tokens, inner)) {
        const body: Seg[] = row.map((token) => seg(token.text, { fg: token.tone ?? "text", bg: "surface" }));
        lines.push([
          ...indent,
          ...fitLine([seg(" ", { bg: "surface" }), ...body], inner + 2, { bg: "surface" }),
        ]);
      }
    }
    return lines;
  }

  lines.push([
    ...indent,
    seg("╭─ ", { fg: "faint" }),
    seg(label, { fg: "muted" }),
    seg(" ─ ", { fg: "faint" }),
    seg("copy", { fg: "accentSoft" }, hit),
  ]);
  for (const tokens of tokensPerLine) {
    for (const row of wrapTokens(tokens, Math.max(4, inner - 2))) {
      lines.push([
        ...indent,
        seg("│ ", { fg: "faint" }),
        ...row.map((token) => seg(token.text, token.tone ? { fg: token.tone } : undefined)),
      ]);
    }
  }
  lines.push([...indent, seg("╰─", { fg: "faint" })]);
  return lines;
}

function wrapTokens(
  tokens: readonly { readonly text: string; readonly tone?: Tone }[],
  width: number,
): { text: string; tone?: Tone }[][] {
  const rows: { text: string; tone?: Tone }[][] = [[]];
  let used = 0;
  for (const token of tokens) {
    let text = "";
    const push = (): void => {
      if (!text) return;
      rows.at(-1)?.push(token.tone ? { text, tone: token.tone } : { text });
      text = "";
    };
    for (const item of graphemes(token.text.replace(/\t/g, "  "))) {
      if (used + item.width > width && used > 0) {
        push();
        rows.push([]);
        used = 0;
      }
      text += item.segment;
      used += item.width;
    }
    push();
  }
  return rows;
}

// ── Composer layout ─────────────────────────────────────────────────────────

export interface ComposerLayout {
  readonly rows: readonly string[];
  readonly cursorRow: number;
  readonly cursorColumn: number;
  readonly rowStarts: readonly number[];
}

export function layoutComposer(text: string, cursor: number, width: number): ComposerLayout {
  const limit = Math.max(1, width);
  const rows: string[] = [""];
  const rowStarts: number[] = [0];
  let used = 0;
  let index = 0;
  let cursorRow = 0;
  let cursorColumn = 0;
  const mark = (): void => {
    if (index === cursor) {
      cursorRow = rows.length - 1;
      cursorColumn = used;
    }
  };
  for (const item of graphemes(text)) {
    if (item.segment === "\n") {
      mark();
      index += 1;
      rows.push("");
      rowStarts.push(index);
      used = 0;
      continue;
    }
    if (used + item.width > limit) {
      rows.push("");
      rowStarts.push(index);
      used = 0;
    }
    mark();
    rows[rows.length - 1] += item.segment;
    used += item.width;
    index += 1;
  }
  mark();
  return { rows, cursorRow, cursorColumn, rowStarts };
}

export function composerIndexAt(layout: ComposerLayout, row: number, column: number): number {
  const safeRow = Math.max(0, Math.min(layout.rows.length - 1, row));
  const start = layout.rowStarts[safeRow] ?? 0;
  let used = 0;
  let offset = 0;
  for (const item of graphemes(layout.rows[safeRow] ?? "")) {
    if (used + item.width / 2 >= column) break;
    used += item.width;
    offset += 1;
  }
  return start + offset;
}
