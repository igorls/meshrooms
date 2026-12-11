/**
 * Reusable full-screen terminal frame renderer:
 * - Alternate screen, synchronized output (?2026h), mouse/paste/focus/Kitty-keys modes
 * - Row-diffed painting with HitRegion tracking and hover styling
 * - Native Kitty Graphics & Sixel image placement lifecycle
 * - Reusable fuzzy Palette overlay renderer
 */

import type { RankedItem } from "./fuzzy";
import { clearKittyImages, deleteKittyImage } from "./image";
import {
  TERMINAL_FOCUS_DISABLE,
  TERMINAL_FOCUS_ENABLE,
  TERMINAL_KEYS_DISABLE,
  TERMINAL_KEYS_ENABLE,
  TERMINAL_PASTE_DISABLE,
  TERMINAL_PASTE_ENABLE,
  TERMINAL_POINTER_DISABLE,
  TERMINAL_POINTER_ENABLE,
} from "./input-filter";
import { EMPTY_LINE, fitLine, lineWidth, seg, sliceLine, spread, truncate, type Line, type Seg } from "./line";
import {
  HYPERLINK_CLOSE,
  hyperlinkOpen,
  progressSequence,
  QUERY_BACKGROUND,
  QUERY_CELL_SIZE,
  QUERY_DA1,
  QUERY_KITTY_GRAPHICS,
  RESET_SGR,
  SYNC_BEGIN,
  SYNC_END,
  terminalSafeText,
  TuiTheme,
  type Style,
} from "./theme";
import { stringWidth } from "./width";

export interface HitRegion {
  readonly from: number;
  readonly to: number;
  readonly hit: string;
}

export interface PixelPlacement {
  readonly key: string;
  readonly screenRow: number;
  readonly screenCol: number;
  readonly rows: number;
  readonly cols: number;
  readonly protocol: "sixel" | "kitty";
  readonly payload: string;
  readonly kittyImageId?: number;
}

export interface FrameCursor {
  readonly row: number; // 1-based screen row
  readonly col: number; // 1-based screen col
  readonly visible: boolean;
}

export interface FramePayload {
  readonly width: number;
  readonly height: number;
  readonly rows: readonly Line[];
  readonly cursor: FrameCursor;
  readonly pixels?: readonly PixelPlacement[];
}

export interface FrameOutput {
  write(chunk: string): unknown;
  readonly columns?: number;
  readonly rows?: number;
}

export interface PaletteItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly meta?: string;
  readonly section?: string;
  readonly keywords?: string;
  readonly current?: boolean;
}

export interface PaletteState {
  readonly kind: string;
  readonly title: string;
  readonly placeholder: string;
  readonly prompt: string;
  readonly query: string;
  readonly items: readonly PaletteItem[];
  readonly visible: readonly RankedItem<PaletteItem>[];
  readonly selected: number;
  readonly loading?: boolean;
  readonly emptyText?: string;
}

export class TerminalFrame {
  private active = false;
  private previousRows: string[] = [];
  private activePixels: PixelPlacement[] = [];
  private regions: HitRegion[][] = [];
  private hoverHit: string | null = null;

  constructor(
    readonly theme: TuiTheme,
    private readonly out: FrameOutput,
    private readonly options: { readonly mouse?: boolean; readonly adaptTheme?: boolean } = {},
  ) {}

  get isActive(): boolean {
    return this.active;
  }

  get hover(): string | null {
    return this.hoverHit;
  }

  setHover(hit: string | null): boolean {
    if (this.hoverHit === hit) return false;
    this.hoverHit = hit;
    return true;
  }

  /** Terminal viewport size, leaving 1 column slack to avoid ConPTY/multiplexer auto-wrap. */
  viewport(): { readonly width: number; readonly height: number } {
    return {
      width: Math.max(24, (this.out.columns ?? 100) - 1),
      height: Math.max(10, this.out.rows ?? 28),
    };
  }

  start(title?: string): void {
    if (this.active) return;
    this.active = true;
    const mouse = this.options.mouse ?? true;
    const adapt = this.options.adaptTheme ?? true;
    let init = `\x1b[22;0t\x1b[?1049h\x1b[2J\x1b[?25h${TERMINAL_PASTE_ENABLE}${TERMINAL_FOCUS_ENABLE}${TERMINAL_KEYS_ENABLE}\x1b[6 q`;
    if (title) init += `\x1b]0;${terminalSafeText(title)}\x07`;
    if (mouse) init += TERMINAL_POINTER_ENABLE;
    if (adapt && this.theme.color) init += QUERY_BACKGROUND;
    if (this.theme.color) init += `${QUERY_DA1}${QUERY_KITTY_GRAPHICS}${QUERY_CELL_SIZE}`;
    this.out.write(init);
  }

  setTitle(title: string): void {
    if (!this.active) return;
    this.out.write(`\x1b]0;${terminalSafeText(title)}\x07`);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    let exit = `${TERMINAL_KEYS_DISABLE}${TERMINAL_POINTER_DISABLE}${TERMINAL_FOCUS_DISABLE}${TERMINAL_PASTE_DISABLE}\x1b[0 q\x1b[?25h\x1b[?1049l\x1b[23;0t`;
    if (this.theme.graphics === "kitty") exit = clearKittyImages() + exit;
    if (this.theme.capabilities.progress) exit = progressSequence("clear") + exit;
    this.out.write(exit);
    this.previousRows = [];
    this.activePixels = [];
    this.regions = [];
  }

  invalidate(): void {
    this.previousRows = [];
    this.activePixels = [];
    if (this.active) {
      this.out.write(this.theme.graphics === "kitty" ? `${clearKittyImages()}\x1b[2J` : "\x1b[2J");
    }
  }

  /** Resolve a 1-based terminal pointer coordinate (x, y) back to its hit id. */
  hitAt(x1: number, y1: number): string | null {
    const row = this.regions[y1 - 1];
    if (!row) return null;
    const col = x1 - 1;
    for (const region of row) {
      if (col >= region.from && col < region.to) return region.hit;
    }
    return null;
  }

  writeRaw(seq: string): void {
    if (this.active) this.out.write(seq);
  }

  paint(payload: FramePayload): void {
    if (!this.active) return;
    const { width, height, rows, cursor } = payload;
    const desiredPixels = payload.pixels ?? [];

    let pixelCleanup = "";
    const samePlacement = (a: PixelPlacement, b: PixelPlacement): boolean =>
      a.key === b.key && a.screenRow === b.screenRow && a.screenCol === b.screenCol;
    for (const prev of this.activePixels) {
      if (desiredPixels.some((next) => samePlacement(prev, next))) continue;
      if (prev.protocol === "kitty" && prev.kittyImageId !== undefined) {
        pixelCleanup += deleteKittyImage(prev.kittyImageId);
      } else {
        for (let r = prev.screenRow; r < Math.min(height, prev.screenRow + prev.rows); r++) {
          this.previousRows[r] = "";
        }
      }
    }

    const regions: HitRegion[][] = [];
    const dirtyRows = new Set<number>();
    let frame = "";
    for (let row = 0; row < height; row++) {
      const rowRegions: HitRegion[] = [];
      const styled = this.renderRow(rows[row] ?? EMPTY_LINE, width, rowRegions);
      regions.push(rowRegions);
      if (this.previousRows[row] === styled) continue;
      this.previousRows[row] = styled;
      dirtyRows.add(row);
      frame += `\x1b[${row + 1};1H\x1b[2K${styled}`;
    }
    this.previousRows.length = height;
    this.regions = regions;

    let pixelDraw = "";
    for (const next of desiredPixels) {
      const unchanged = this.activePixels.some((prev) => samePlacement(prev, next));
      let touched = false;
      for (let r = next.screenRow; r < next.screenRow + next.rows; r++) {
        if (dirtyRows.has(r)) {
          touched = true;
          break;
        }
      }
      if (!unchanged || touched) {
        pixelDraw += `\x1b[${next.screenRow + 1};${next.screenCol + 1}H${next.payload}`;
      }
    }
    this.activePixels = [...desiredPixels];

    const cRow = Math.max(1, Math.min(height, cursor.row));
    const cCol = Math.max(1, Math.min(width, cursor.col));
    this.out.write(
      `${SYNC_BEGIN}\x1b[?25l${pixelCleanup}${frame}${pixelDraw}\x1b[${cRow};${cCol}H${cursor.visible ? "\x1b[?25h" : ""}${SYNC_END}`,
    );
  }

  renderRow(line: Line, width: number, regions: HitRegion[]): string {
    let out = "";
    let column = 0;
    for (const part of line) {
      if (column >= width) break;
      let drawn = terminalSafeText(part.text);
      if (!drawn) continue;
      let cells = stringWidth(drawn);
      if (column + cells > width) {
        const sliced = sliceLine([{ ...part, text: drawn }], 0, width - column);
        drawn = sliced[0]?.text ?? "";
        if (!drawn) break;
        cells = stringWidth(drawn);
      }
      let style = part.style;
      if (part.hit) {
        const last = regions.at(-1);
        if (last && last.hit === part.hit && last.to === column) {
          regions[regions.length - 1] = { ...last, to: column + cells };
        } else {
          regions.push({ from: column, to: column + cells, hit: part.hit });
        }
        const hoverable = part.hit !== "composer" && part.hit !== "scroll";
        if (part.hit === this.hoverHit && hoverable) style = this.hoverStyle(style);
      }
      const open = this.theme.open(style);
      const text = open ? `${open}${drawn}${RESET_SGR}` : drawn;
      out +=
        part.link && this.theme.capabilities.hyperlinks ? `${hyperlinkOpen(part.link)}${text}${HYPERLINK_CLOSE}` : text;
      column += cells;
    }
    if (this.theme.paintCanvas && column < width) {
      const open = this.theme.open(undefined);
      out += open ? `${open}${" ".repeat(width - column)}${RESET_SGR}` : " ".repeat(width - column);
    }
    return out;
  }

  private hoverStyle(style: Style | undefined): Style {
    if (!this.theme.rich) return { ...style, underline: true };
    const background = style?.bg;
    if (background === undefined || background === "surface" || background === "rail") {
      return { ...style, bg: "surfaceHi", fg: style?.fg ?? "strong" };
    }
    if (background === "surfaceHi" || background === "railActive") {
      return { ...style, bg: "selection", fg: "strong" };
    }
    return { ...style, bold: true, underline: true };
  }
}

/** Build the bordered/tinted fuzzy palette panel lines above the composer. */
export function buildPalettePanel(palette: PaletteState, width: number, maxRows: number, theme: TuiTheme): Line[] {
  const rich = theme.rich;
  const band = (selected: boolean): Style | undefined =>
    rich ? { bg: selected ? "surfaceHi" : "surface" } : undefined;
  const inner = Math.max(12, width - 2);
  const blank = (text: string): Line => [
    seg(" "),
    ...fitLine([seg(`  ${text}`, { fg: "muted", ...band(false) })], inner, band(false)),
  ];

  const headerLine: Line = [
    seg(" "),
    ...spread(
      [seg(` ${palette.title}`, { fg: "accent", bold: true, ...band(false) })],
      [seg("↑↓ pick · Enter · Esc ", { fg: "faint", ...band(false) })],
      inner,
      band(false),
    ),
  ];

  if (palette.loading) return [headerLine, blank("Loading…")];
  if (palette.visible.length === 0) {
    return [
      headerLine,
      blank(
        palette.query
          ? `Nothing matches "${truncate(palette.query, 24)}"`
          : (palette.emptyText ?? "Nothing here yet"),
      ),
    ];
  }

  type Row = { readonly header: string } | { readonly index: number };
  const display: Row[] = [];
  let section = "";
  palette.visible.forEach((entry, index) => {
    if (!palette.query && entry.item.section && entry.item.section !== section) {
      section = entry.item.section;
      display.push({ header: section });
    }
    display.push({ index });
  });

  const bodyBudget = Math.max(1, maxRows - 1);
  const selectedRow = Math.max(0, display.findIndex((row) => "index" in row && row.index === palette.selected));
  const count = Math.min(display.length, bodyBudget);
  const start = Math.max(0, Math.min(selectedRow - Math.floor(count / 2), display.length - count));

  const metaOf = (item: PaletteItem): string =>
    item.current ? (item.meta ? `current · ${item.meta}` : "current") : (item.meta ?? "");
  const widestMeta = Math.max(0, ...palette.visible.map((entry) => stringWidth(metaOf(entry.item))));
  const labelWidth = Math.min(
    34,
    Math.max(...palette.visible.map((entry) => stringWidth(entry.item.label))),
    Math.max(10, Math.min(inner - 20, inner - 5 - widestMeta)),
  );

  const itemLines = display.slice(start, start + count).map((row): Line => {
    if ("header" in row) {
      return [
        seg(" "),
        ...fitLine([seg(`   ${row.header.toUpperCase()}`, { fg: "faint", ...band(false) })], inner, band(false)),
      ];
    }
    const entry = palette.visible[row.index];
    if (!entry) return EMPTY_LINE;
    const { item } = entry;
    const selected = row.index === palette.selected;
    const hit = `palette:${row.index}`;
    const fill = band(selected);
    const base: Style = { ...fill, ...(selected ? { fg: "strong", bold: true } : { fg: "text" }) };
    const matched: Style = { ...fill, fg: "accent", bold: true };
    const label = truncate(item.label, labelWidth);
    const labelSegs: Seg[] = [];
    Array.from(label).forEach((char, position) => {
      const style = entry.positions.includes(position) ? matched : base;
      const last = labelSegs.at(-1);
      if (last && last.style === style) labelSegs[labelSegs.length - 1] = { ...last, text: last.text + char };
      else labelSegs.push({ text: char, style, hit });
    });
    const left: Seg[] = [
      seg(selected ? " › " : "   ", { ...fill, fg: "accent", bold: true }, hit),
      ...labelSegs,
      seg(" ".repeat(Math.max(0, labelWidth - stringWidth(label))), fill, hit),
    ];
    const meta = metaOf(item);
    const descriptionRoom = inner - 3 - labelWidth - 2 - stringWidth(meta) - 3;
    if (item.description && descriptionRoom > 8) {
      left.push(seg(`  ${truncate(item.description, descriptionRoom)}`, { ...fill, fg: "muted" }, hit));
    }
    const right: Seg[] = meta ? [seg(`${meta} `, { ...fill, fg: item.current ? "success" : "faint" }, hit)] : [];
    return [seg(" "), ...spread(left, right, inner, fill).map((part) => (part.hit ? part : { ...part, hit }))];
  });

  return [headerLine, ...itemLines];
}
