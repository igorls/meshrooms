/**
 * Zero-dependency terminal image engine.
 *
 * Uses Bun's built-in `Bun.Image` for format decoding (PNG, JPEG, WebP, GIF,
 * AVIF, BMP) and resizing, paired with a pure-TS PNG RGBA reader (`Bun.inflateSync`)
 * to emit Kitty Graphics, Sixel, or truecolor half-block (`▀`) previews.
 */

import type { Line, Seg } from "./line";
import type { Rgb, TuiGraphicsCapability } from "./theme";

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface RenderedTerminalImage {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly cols: number;
  readonly rows: number;
  readonly halfBlockLines: readonly Line[];
  readonly pixel?: {
    readonly protocol: "sixel" | "kitty";
    readonly payload: string;
    readonly kittyImageId?: number;
  };
}

export interface PrepareImageOptions {
  readonly maxCols: number;
  readonly maxRows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly backgroundRgb: Rgb;
  readonly protocol: TuiGraphicsCapability;
  readonly kittyImageId?: number;
  readonly maxPixelSide?: number;
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

/** Pure-TS PNG -> RGBA decoder (color types 0, 2, 3, 4, 6; 8-bit and 16-bit non-interlaced). */
export function decodePngRgba(bytes: Uint8Array): DecodedRgbaImage | null {
  if (bytes.length < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;

    if (type === "IHDR") {
      if (length < 13) return null;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      transparency = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || interlace !== 0 || idatChunks.length === 0) return null;
  if (bitDepth !== 8 && bitDepth !== 16) return null;

  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) return null;
  if (colorType === 3 && (!palette || bitDepth !== 8)) return null;

  const totalIdat = idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let pos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos);
    pos += chunk.byteLength;
  }

  let raw: Uint8Array;
  try {
    raw = inflateZlib(compressed);
  } catch {
    return null;
  }

  const bytesPerChannel = bitDepth / 8;
  const bpp = channels * bytesPerChannel;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart]!;
    for (let x = 0; x < stride; x++) {
      const value = raw[rowStart + 1 + x]!;
      const left = x >= bpp ? curr[x - bpp]! : 0;
      const up = prev[x]!;
      const upLeft = x >= bpp ? prev[x - bpp]! : 0;
      let recon = value;
      if (filter === 1) recon = (value + left) & 0xff;
      else if (filter === 2) recon = (value + up) & 0xff;
      else if (filter === 3) recon = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (value + paethPredictor(left, up, upLeft)) & 0xff;
      curr[x] = recon;
    }

    const dstRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = dstRow + x * 4;
      if (colorType === 6) {
        rgba[d] = curr[s]!;
        rgba[d + 1] = curr[s + bytesPerChannel]!;
        rgba[d + 2] = curr[s + bytesPerChannel * 2]!;
        rgba[d + 3] = curr[s + bytesPerChannel * 3]!;
      } else if (colorType === 2) {
        rgba[d] = curr[s]!;
        rgba[d + 1] = curr[s + bytesPerChannel]!;
        rgba[d + 2] = curr[s + bytesPerChannel * 2]!;
        rgba[d + 3] = 255;
      } else if (colorType === 0) {
        const g = curr[s]!;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = 255;
      } else if (colorType === 4) {
        const g = curr[s]!;
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = curr[s + bytesPerChannel]!;
      } else if (colorType === 3 && palette) {
        const idx = curr[s]!;
        rgba[d] = palette[idx * 3] ?? 0;
        rgba[d + 1] = palette[idx * 3 + 1] ?? 0;
        rgba[d + 2] = palette[idx * 3 + 2] ?? 0;
        rgba[d + 3] = transparency && idx < transparency.length ? transparency[idx]! : 255;
      }
    }
    prev.set(curr);
  }

  return { width, height, rgba };
}

function inflateZlib(zlibBytes: Uint8Array): Uint8Array {
  if (zlibBytes.length < 6) throw new Error("Truncated zlib stream");
  const flg = zlibBytes[1]!;
  const hasDict = (flg & 0x20) !== 0;
  const headerLen = hasDict ? 6 : 2;
  const deflatePayload = new Uint8Array(zlibBytes.subarray(headerLen, zlibBytes.length - 4));
  return Bun.inflateSync(deflatePayload);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function fitImageCells(
  sourceWidth: number,
  sourceHeight: number,
  maxCols: number,
  maxRows: number,
  cellWidth = 8,
  cellHeight = 16,
): { readonly cols: number; readonly rows: number } {
  const safeW = Math.max(1, sourceWidth);
  const safeH = Math.max(1, sourceHeight);
  const safeCellW = Math.max(4, cellWidth);
  const safeCellH = Math.max(6, cellHeight);
  const maxPxW = Math.max(safeCellW, Math.floor(maxCols) * safeCellW);
  const maxPxH = Math.max(safeCellH, Math.floor(maxRows) * safeCellH);
  const scale = Math.min(maxPxW / safeW, maxPxH / safeH, 1);
  const targetPxW = Math.max(safeCellW, safeW * scale);
  const targetPxH = Math.max(safeCellH, safeH * scale);
  const cols = Math.max(2, Math.min(Math.floor(maxCols), Math.round(targetPxW / safeCellW)));
  const rows = Math.max(1, Math.min(Math.floor(maxRows), Math.round(targetPxH / safeCellH)));
  return { cols, rows };
}

function blendRgb(r: number, g: number, b: number, a: number, bg: Rgb): Rgb {
  if (a >= 255) return [r, g, b];
  if (a <= 0) return bg;
  const alpha = a / 255;
  const inv = 1 - alpha;
  return [
    Math.round(r * alpha + bg[0] * inv),
    Math.round(g * alpha + bg[1] * inv),
    Math.round(b * alpha + bg[2] * inv),
  ];
}

export function renderHalfBlockLines(image: DecodedRgbaImage, backgroundRgb: Rgb, indent = ""): Line[] {
  const { width, height, rgba } = image;
  const rowCount = Math.ceil(height / 2);
  const lines: Line[] = [];

  for (let row = 0; row < rowCount; row++) {
    const segs: Seg[] = indent ? [{ text: indent }] : [];
    const topY = row * 2;
    const botY = topY + 1;

    let runText = "";
    let runFg: Rgb | null = null;
    let runBg: Rgb | null = null;
    const flush = (): void => {
      if (!runText || !runFg || !runBg) return;
      segs.push({ text: runText, style: { fg: runFg, bg: runBg } });
      runText = "";
    };

    for (let x = 0; x < width; x++) {
      const ti = (topY * width + x) * 4;
      const fg = blendRgb(rgba[ti]!, rgba[ti + 1]!, rgba[ti + 2]!, rgba[ti + 3]!, backgroundRgb);
      let bg = backgroundRgb;
      if (botY < height) {
        const bi = (botY * width + x) * 4;
        bg = blendRgb(rgba[bi]!, rgba[bi + 1]!, rgba[bi + 2]!, rgba[bi + 3]!, backgroundRgb);
      }

      if (
        runFg &&
        runBg &&
        fg[0] === runFg[0] &&
        fg[1] === runFg[1] &&
        fg[2] === runFg[2] &&
        bg[0] === runBg[0] &&
        bg[1] === runBg[1] &&
        bg[2] === runBg[2]
      ) {
        runText += "▀";
      } else {
        flush();
        runFg = fg;
        runBg = bg;
        runText = "▀";
      }
    }
    flush();
    lines.push(segs);
  }

  return lines;
}

const BAYER_4X4 = [
  -0.46875, 0.03125, -0.34375, 0.15625, 0.28125, -0.21875, 0.40625, -0.09375, -0.28125, 0.21875, -0.40625, 0.09375,
  0.46875, -0.03125, 0.34375, -0.15625,
] as const;

const R_LEVELS = 6;
const G_LEVELS = 7;
const B_LEVELS = 6;

export function encodeSixel(image: DecodedRgbaImage, backgroundRgb: Rgb): string {
  const { width, height, rgba } = image;
  const indexed = new Uint8Array(width * height);
  const usedColors = new Uint8Array(R_LEVELS * G_LEVELS * B_LEVELS);

  const rStep = 255 / (R_LEVELS - 1);
  const gStep = 255 / (G_LEVELS - 1);
  const bStep = 255 / (B_LEVELS - 1);

  for (let y = 0; y < height; y++) {
    const bayerRow = (y & 3) * 4;
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const [r, g, b] = blendRgb(rgba[p]!, rgba[p + 1]!, rgba[p + 2]!, rgba[p + 3]!, backgroundRgb);
      const d = BAYER_4X4[bayerRow + (x & 3)]!;
      const ri = Math.max(0, Math.min(R_LEVELS - 1, Math.round((r + d * rStep) / rStep)));
      const gi = Math.max(0, Math.min(G_LEVELS - 1, Math.round((g + d * gStep) / gStep)));
      const bi = Math.max(0, Math.min(B_LEVELS - 1, Math.round((b + d * bStep) / bStep)));
      const idx = (ri * G_LEVELS + gi) * B_LEVELS + bi;
      indexed[y * width + x] = idx;
      usedColors[idx] = 1;
    }
  }

  const parts: string[] = [`\x1bP0;1;0q"1;1;${width};${height}`];

  for (let ri = 0; ri < R_LEVELS; ri++) {
    const rp = Math.round((ri / (R_LEVELS - 1)) * 100);
    for (let gi = 0; gi < G_LEVELS; gi++) {
      const gp = Math.round((gi / (G_LEVELS - 1)) * 100);
      for (let bi = 0; bi < B_LEVELS; bi++) {
        const idx = (ri * G_LEVELS + gi) * B_LEVELS + bi;
        if (!usedColors[idx]) continue;
        const bp = Math.round((bi / (B_LEVELS - 1)) * 100);
        parts.push(`#${idx};2;${rp};${gp};${bp}`);
      }
    }
  }

  const bandColors = new Uint8Array(R_LEVELS * G_LEVELS * B_LEVELS);
  const activeColorList: number[] = [];
  const bandMask = new Uint8Array(width);

  for (let bandY = 0; bandY < height; bandY += 6) {
    const bandHeight = Math.min(6, height - bandY);
    activeColorList.length = 0;

    for (let dy = 0; dy < bandHeight; dy++) {
      const rowOffset = (bandY + dy) * width;
      for (let x = 0; x < width; x++) {
        const c = indexed[rowOffset + x]!;
        if (!bandColors[c]) {
          bandColors[c] = 1;
          activeColorList.push(c);
        }
      }
    }

    for (let ci = 0; ci < activeColorList.length; ci++) {
      const color = activeColorList[ci]!;
      bandColors[color] = 0;
      bandMask.fill(0);

      let lastX = -1;
      for (let dy = 0; dy < bandHeight; dy++) {
        const bit = 1 << dy;
        const rowOffset = (bandY + dy) * width;
        for (let x = 0; x < width; x++) {
          if (indexed[rowOffset + x] === color) {
            bandMask[x] = bandMask[x]! | bit;
            if (x > lastX) lastX = x;
          }
        }
      }
      if (lastX < 0) continue;

      let line = `#${color}`;
      let x = 0;
      while (x <= lastX) {
        const mask = bandMask[x]!;
        let run = 1;
        while (x + run <= lastX && bandMask[x + run] === mask) run++;
        const ch = String.fromCharCode(63 + mask);
        if (run >= 4) line += `!${run}${ch}`;
        else line += ch.repeat(run);
        x += run;
      }
      parts.push(line, ci < activeColorList.length - 1 ? "$" : "");
    }

    if (bandY + 6 < height) parts.push("-");
  }

  parts.push("\x1b\\");
  return parts.join("");
}

export function encodeKittyGraphics(
  pngBytes: Uint8Array,
  options: { readonly id: number; readonly cols: number; readonly rows: number },
): string {
  const b64 = Buffer.from(pngBytes).toString("base64");
  const chunkSize = 4096;
  const chunks: string[] = [];
  for (let offset = 0; offset < b64.length; offset += chunkSize) {
    const slice = b64.slice(offset, offset + chunkSize);
    const more = offset + chunkSize < b64.length ? 1 : 0;
    if (offset === 0) {
      chunks.push(
        `\x1b_Ga=T,f=100,i=${options.id},c=${options.cols},r=${options.rows},C=1,q=2,m=${more};${slice}\x1b\\`,
      );
    } else {
      chunks.push(`\x1b_Gm=${more},q=2;${slice}\x1b\\`);
    }
  }
  return chunks.join("");
}

export function deleteKittyImage(id: number): string {
  return `\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`;
}

export function clearKittyImages(): string {
  return "\x1b_Ga=d,d=a,q=2\x1b\\";
}

interface BunImageInstance {
  metadata(): Promise<{ width?: number; height?: number }>;
  resize(width: number, height: number, options?: { fit?: "fill" | "inside" }): BunImageInstance;
  png(): { bytes(): Promise<Uint8Array> };
}

type BunImageCtor = new (bytes: Uint8Array) => BunImageInstance;

function bunImageCtor(): BunImageCtor | undefined {
  if (!("Image" in Bun)) return undefined;
  const candidate: unknown = Bun.Image;
  return typeof candidate === "function" ? (candidate as BunImageCtor) : undefined;
}

export async function prepareTerminalImage(
  bytes: Uint8Array,
  options: PrepareImageOptions,
): Promise<RenderedTerminalImage | null> {
  if (bytes.byteLength < 8) return null;
  const ImageCtor = bunImageCtor();
  if (!ImageCtor) return null;

  const img = new ImageCtor(bytes);
  const meta = await img.metadata().catch(() => null);
  const sourceWidth = meta?.width ?? 0;
  const sourceHeight = meta?.height ?? 0;
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;

  const { cols, rows } = fitImageCells(
    sourceWidth,
    sourceHeight,
    options.maxCols,
    options.maxRows,
    options.cellWidth,
    options.cellHeight,
  );

  const hbW = Math.max(2, cols);
  const hbH = Math.max(2, rows * 2);
  const hbPng = await new ImageCtor(bytes).resize(hbW, hbH, { fit: "fill" }).png().bytes();
  const hbDecoded = decodePngRgba(hbPng);
  if (!hbDecoded) return null;
  const halfBlockLines = renderHalfBlockLines(hbDecoded, options.backgroundRgb);

  let pixel: RenderedTerminalImage["pixel"];
  if (options.protocol === "kitty" || options.protocol === "sixel") {
    const maxSide = options.maxPixelSide ?? (options.protocol === "kitty" ? 1_024 : 720);
    const rawPxW = Math.min(sourceWidth, cols * options.cellWidth);
    const rawPxH = Math.min(sourceHeight, rows * options.cellHeight);
    const scale = Math.min(1, maxSide / Math.max(1, rawPxW, rawPxH));
    const pxW = Math.max(4, Math.round(rawPxW * scale));
    // Sixel emits 6-pixel-tall bands; rounding height down to a multiple of 6 fitting inside
    // `rows * cellHeight` prevents the bottom band from bleeding into the text row beneath it.
    const rawScaledH = Math.max(4, Math.round(rawPxH * scale));
    const pxH =
      options.protocol === "sixel"
        ? Math.max(6, Math.floor(Math.min(rawScaledH, rows * options.cellHeight) / 6) * 6)
        : rawScaledH;
    const resizedPng = await new ImageCtor(bytes).resize(pxW, pxH, { fit: "inside" }).png().bytes();
    if (options.protocol === "kitty") {
      const kittyImageId = options.kittyImageId ?? 1;
      pixel = {
        protocol: "kitty",
        payload: encodeKittyGraphics(resizedPng, { id: kittyImageId, cols, rows }),
        kittyImageId,
      };
    } else {
      const decodedPx = decodePngRgba(resizedPng);
      if (decodedPx) {
        pixel = {
          protocol: "sixel",
          payload: encodeSixel(decodedPx, options.backgroundRgb),
        };
      }
    }
  }

  return {
    sourceWidth,
    sourceHeight,
    cols,
    rows,
    halfBlockLines,
    ...(pixel ? { pixel } : {}),
  };
}
