/** Grapheme-aware multi-line text buffer with cursor motion for the TUI composer. */

import { graphemes } from "./width";

function toGraphemes(text: string): string[] {
  return [...graphemes(text)].map(({ segment }) => segment);
}

export class ComposerBuffer {
  private chars: string[] = [];
  private position = 0;

  get text(): string {
    return this.chars.join("");
  }

  get cursor(): number {
    return this.position;
  }

  get isEmpty(): boolean {
    return this.chars.length === 0;
  }

  set(text: string): void {
    this.chars = toGraphemes(text);
    this.position = this.chars.length;
  }

  clear(): void {
    this.chars = [];
    this.position = 0;
  }

  insert(text: string): void {
    const incoming = toGraphemes(text);
    this.chars.splice(this.position, 0, ...incoming);
    this.position += incoming.length;
  }

  replaceRange(start: number, end: number, text: string): void {
    const from = Math.max(0, Math.min(this.chars.length, start));
    const to = Math.max(from, Math.min(this.chars.length, end));
    const incoming = toGraphemes(text);
    this.chars.splice(from, to - from, ...incoming);
    this.position = from + incoming.length;
  }

  backspace(): void {
    if (this.position === 0) return;
    this.chars.splice(this.position - 1, 1);
    this.position -= 1;
  }

  deleteForward(): void {
    if (this.position >= this.chars.length) return;
    this.chars.splice(this.position, 1);
  }

  move(delta: number): void {
    this.position = Math.max(0, Math.min(this.chars.length, this.position + delta));
  }

  moveTo(index: number): void {
    this.position = Math.max(0, Math.min(this.chars.length, index));
  }

  private wordBoundary(direction: -1 | 1): number {
    let index = this.position;
    const isSpace = (at: number): boolean => /\s/.test(this.chars[at] ?? " ");
    if (direction < 0) {
      while (index > 0 && isSpace(index - 1)) index--;
      while (index > 0 && !isSpace(index - 1)) index--;
    } else {
      while (index < this.chars.length && isSpace(index)) index++;
      while (index < this.chars.length && !isSpace(index)) index++;
    }
    return index;
  }

  moveWord(direction: -1 | 1): void {
    this.position = this.wordBoundary(direction);
  }

  deleteWordBack(): void {
    const start = this.wordBoundary(-1);
    this.chars.splice(start, this.position - start);
    this.position = start;
  }

  private lineBounds(): { readonly start: number; readonly end: number } {
    let start = this.position;
    while (start > 0 && this.chars[start - 1] !== "\n") start--;
    let end = this.position;
    while (end < this.chars.length && this.chars[end] !== "\n") end++;
    return { start, end };
  }

  moveLineEdge(edge: "start" | "end"): void {
    const bounds = this.lineBounds();
    this.position = edge === "start" ? bounds.start : bounds.end;
  }

  deleteToLineStart(): void {
    const { start } = this.lineBounds();
    this.chars.splice(start, this.position - start);
    this.position = start;
  }

  moveVertical(direction: -1 | 1): boolean {
    const { start, end } = this.lineBounds();
    const column = this.position - start;
    if (direction < 0) {
      if (start === 0) return false;
      let previousStart = start - 1;
      while (previousStart > 0 && this.chars[previousStart - 1] !== "\n") previousStart--;
      this.position = Math.min(start - 1, previousStart + column);
      return true;
    }
    if (end >= this.chars.length) return false;
    let nextEnd = end + 1;
    while (nextEnd < this.chars.length && this.chars[nextEnd] !== "\n") nextEnd++;
    this.position = Math.min(nextEnd, end + 1 + column);
    return true;
  }
}
