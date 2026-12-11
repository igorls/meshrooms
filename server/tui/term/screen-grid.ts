import { graphemes } from "./width";

/**
 * A terminal screen as text: feed it the bytes a program wrote and read back
 * what is on screen. The full-screen TUI repaints only the rows that changed,
 * so the tail of the byte stream is not a frame; the grid is.
 *
 * It emulates what the three renderers and a Windows pseudo-console emit:
 * absolute and relative cursor moves, line and screen erase, scrolling (at the
 * bottom row, inside a scroll region, and by request), insert and delete of
 * lines and characters, save and restore of the cursor, line wrap at the right
 * edge, and the alternate screen. Styling, other modes and OSC strings are
 * skipped.
 *
 * `write` takes output as it arrives (a sequence cut in two by a chunk boundary
 * is finished by the next chunk), and `resize` changes the size the way a
 * terminal does: what is on screen stays, cut or padded, until the program
 * draws again. Replaying a whole capture at its final size would lay old, wider
 * frames into a narrower grid.
 */
export class TerminalGrid {
  private grid: string[][];
  private row = 0;
  private column = 0;
  /** The cursor sits past the last column: the next character starts a new line. */
  private wrapPending = false;
  private top = 0;
  private bottom: number;
  private saved = { row: 0, column: 0 };
  /** The normal screen and its cursor, kept while the alternate screen is shown. */
  private main: { grid: string[][]; row: number; column: number } | null = null;
  /** The start of an escape sequence whose end has not arrived yet. */
  private pending = "";

  constructor(
    private cols: number,
    private rows: number,
  ) {
    this.grid = Array.from({ length: rows }, () => blank(cols));
    this.bottom = rows - 1;
  }

  /** What is on screen now, one string per row, trailing blanks removed. */
  screen(): string[] {
    return this.grid.map((cells) => cells.join("").trimEnd());
  }

  resize(cols: number, rows: number): void {
    const fit = (grid: string[][]): string[][] => {
      const next = grid.slice(0, rows).map((cells) => {
        const row = cells.slice(0, cols);
        while (row.length < cols) row.push(" ");
        return row;
      });
      while (next.length < rows) next.push(blank(cols));
      return next;
    };
    this.grid = fit(this.grid);
    if (this.main) this.main = { ...this.main, grid: fit(this.main.grid) };
    this.cols = cols;
    this.rows = rows;
    this.top = 0;
    this.bottom = rows - 1;
    this.row = Math.min(this.row, rows - 1);
    this.column = Math.min(this.column, cols - 1);
    this.wrapPending = false;
  }

  write(chunk: string): void {
    const ansi = this.pending + chunk;
    this.pending = "";
    const consumed = this.apply(ansi);
    if (consumed < ansi.length) this.pending = ansi.slice(consumed);
  }

  /** Apply `ansi` to the screen; returns how much of it was complete and used. */
  private apply(ansi: string): number {
    const { cols, rows } = this;
    const blankRow = (): string[] => blank(cols);
    let { grid, row, column, wrapPending, top, bottom, saved, main } = this;
    let index = 0;
    /** Where an unfinished escape sequence starts, when the chunk ends inside one. */
    let cut = -1;

    const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));
    const scrollUp = (count: number): void => {
      for (let step = 0; step < count; step++) {
        grid.splice(top, 1);
        grid.splice(bottom, 0, blankRow());
      }
    };
    const scrollDown = (count: number): void => {
      for (let step = 0; step < count; step++) {
        grid.splice(bottom, 1);
        grid.splice(top, 0, blankRow());
      }
    };
    const lineFeed = (): void => {
      if (row === bottom) scrollUp(1);
      else row = Math.min(rows - 1, row + 1);
    };
    const eraseCells = (target: number, from: number, to: number): void => {
      grid[target]?.fill(" ", clamp(from, 0, cols), clamp(to, 0, cols));
    };

    while (index < ansi.length) {
      const char = ansi[index] ?? "";
      if (char === "\x1b") {
        const next = ansi[index + 1];
        if (next === "]") {
          // OSC: runs to BEL or ST.
          const bell = ansi.indexOf("\x07", index);
          const terminator = ansi.indexOf("\x1b\\", index + 2);
          if (bell < 0 && terminator < 0) {
            cut = index;
            break;
          }
          index = bell >= 0 && (terminator < 0 || bell < terminator) ? bell + 1 : terminator + 2;
          continue;
        }
        if (next === "[") {
          let end = index + 2;
          while (end < ansi.length) {
            const code = ansi.charCodeAt(end);
            if (code >= 0x40 && code <= 0x7e) break;
            end++;
          }
          if (end >= ansi.length) {
            cut = index;
            break;
          }
          const params = ansi.slice(index + 2, end);
          const final = ansi[end] ?? "";
          index = end + 1;
          if (params === "?1049" || params === "?1047" || params === "?47") {
            if (final === "h" && !main) {
              main = { grid, row, column };
              grid = Array.from({ length: rows }, blankRow);
              row = 0;
              column = 0;
            } else if (final === "l" && main) {
              ({ grid, row, column } = main);
              main = null;
            }
            wrapPending = false;
            continue;
          }
          // Private and intermediate forms (modes, key protocols, cursor shape) draw nothing.
          if (/[?<>=!$ "']/.test(params)) continue;
          const numbers = params.split(";").map((part) => (part === "" ? undefined : Number(part)));
          const first = numbers[0];
          const count = Math.max(1, first ?? 1);
          wrapPending = false;
          switch (final) {
            case "H":
            case "f":
              row = clamp((first ?? 1) - 1, 0, rows - 1);
              column = clamp((numbers[1] ?? 1) - 1, 0, cols - 1);
              break;
            case "A":
              row = Math.max(row >= top ? top : 0, row - count);
              break;
            case "B":
            case "e":
              row = Math.min(row <= bottom ? bottom : rows - 1, row + count);
              break;
            case "C":
            case "a":
              column = Math.min(cols - 1, column + count);
              break;
            case "D":
              column = Math.max(0, column - count);
              break;
            case "E":
              row = Math.min(rows - 1, row + count);
              column = 0;
              break;
            case "F":
              row = Math.max(0, row - count);
              column = 0;
              break;
            case "G":
            case "`":
              column = clamp((first ?? 1) - 1, 0, cols - 1);
              break;
            case "d":
              row = clamp((first ?? 1) - 1, 0, rows - 1);
              break;
            case "K":
              if ((first ?? 0) === 0) eraseCells(row, column, cols);
              else if (first === 1) eraseCells(row, 0, column + 1);
              else eraseCells(row, 0, cols);
              break;
            case "J":
              if ((first ?? 0) === 0) {
                eraseCells(row, column, cols);
                for (let target = row + 1; target < rows; target++) eraseCells(target, 0, cols);
              } else if (first === 1) {
                for (let target = 0; target < row; target++) eraseCells(target, 0, cols);
                eraseCells(row, 0, column + 1);
              } else {
                for (let target = 0; target < rows; target++) eraseCells(target, 0, cols);
              }
              break;
            case "X":
              eraseCells(row, column, column + count);
              break;
            case "P": {
              const cells = grid[row];
              if (cells) {
                cells.splice(column, Math.min(count, cols - column));
                while (cells.length < cols) cells.push(" ");
              }
              break;
            }
            case "@": {
              const cells = grid[row];
              if (cells) {
                cells.splice(column, 0, ...Array.from({ length: Math.min(count, cols - column) }, () => " "));
                cells.length = cols;
              }
              break;
            }
            case "L":
              if (row >= top && row <= bottom) {
                for (let step = 0; step < count; step++) {
                  grid.splice(bottom, 1);
                  grid.splice(row, 0, blankRow());
                }
              }
              break;
            case "M":
              if (row >= top && row <= bottom) {
                for (let step = 0; step < count; step++) {
                  grid.splice(row, 1);
                  grid.splice(bottom, 0, blankRow());
                }
              }
              break;
            case "S":
              scrollUp(count);
              break;
            case "T":
              scrollDown(count);
              break;
            case "r":
              top = clamp((first ?? 1) - 1, 0, rows - 1);
              bottom = clamp((numbers[1] ?? rows) - 1, top, rows - 1);
              row = 0;
              column = 0;
              break;
            case "s":
              saved = { row, column };
              break;
            case "u":
              ({ row, column } = saved);
              break;
          }
          continue;
        }
        if (next === undefined || ((next === "(" || next === ")" || next === "#") && index + 2 >= ansi.length)) {
          cut = index;
          break;
        }
        if (next === "7") saved = { row, column };
        else if (next === "8") ({ row, column } = saved);
        else if (next === "M") {
          if (row === top) scrollDown(1);
          else row = Math.max(0, row - 1);
        } else if (next === "D") lineFeed();
        else if (next === "E") {
          lineFeed();
          column = 0;
        }
        wrapPending = false;
        // Two-byte escapes; charset selections (`ESC ( B`) carry one more byte.
        index += next === "(" || next === ")" || next === "#" ? 3 : 2;
        continue;
      }
      if (char === "\r") {
        column = 0;
        wrapPending = false;
        index += 1;
        continue;
      }
      if (char === "\n") {
        lineFeed();
        wrapPending = false;
        index += 1;
        continue;
      }
      if (char === "\b") {
        column = Math.max(0, column - 1);
        wrapPending = false;
        index += 1;
        continue;
      }
      if (char < " ") {
        index += 1;
        continue;
      }

      // Printable run up to the next control byte.
      let end = index;
      while (end < ansi.length && (ansi[end] ?? "") >= " " && ansi[end] !== "\x1b") end++;
      for (const item of graphemes(ansi.slice(index, end))) {
        if (item.width === 0) continue;
        if (wrapPending || column + item.width > cols) {
          column = 0;
          lineFeed();
          wrapPending = false;
        }
        const cells = grid[row];
        if (cells) {
          cells[column] = item.segment;
          if (item.width === 2 && column + 1 < cols) cells[column + 1] = "";
        }
        column += item.width;
        if (column >= cols) {
          column = cols - 1;
          wrapPending = true;
        }
      }
      index = end;
    }
    Object.assign(this, { grid, row, column, wrapPending, top, bottom, saved, main });
    return cut >= 0 ? cut : ansi.length;
  }
}

function blank(cols: number): string[] {
  return Array.from({ length: cols }, () => " ");
}

/** Replay a whole capture onto a screen of one size and return what it shows at the end. */
export function screenGrid(ansi: string, cols: number, rows: number): string[] {
  const grid = new TerminalGrid(cols, rows);
  grid.write(ansi);
  return grid.screen();
}
