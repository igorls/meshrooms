/**
 * Terminal theme for the full-screen TUI.
 *
 * One palette, four colour depths: 24-bit where supported, xterm-256 cube where
 * not, 16 ANSI colours on legacy consoles, and plain text under NO_COLOR.
 * Surfaces are derived from the terminal's own background when OSC 11 replies,
 * falling back to Meshrooms palette tokens (DESIGN.md).
 */

export type ColorDepth = "none" | "16" | "256" | "truecolor";
export type ThemeMode = "dark" | "light";
export type Rgb = readonly [number, number, number];
export type TuiGraphicsCapability = "kitty" | "sixel" | "halfblock" | "none";

export type Tone =
  | "canvas"
  | "text"
  | "strong"
  | "muted"
  | "faint"
  | "accent"
  | "accentSoft"
  | "user"
  | "agent"
  | "rail"
  | "railActive"
  | "railText"
  | "railMuted"
  | "success"
  | "warning"
  | "danger"
  | "onAccent"
  | "surface"
  | "surfaceHi"
  | "selection"
  | "synKeyword"
  | "synString"
  | "synComment"
  | "synNumber"
  | "synFunction";

export interface Style {
  readonly fg?: Tone | Rgb;
  readonly bg?: Tone | Rgb;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly inverse?: boolean;
}

export interface TerminalCapabilities {
  readonly depth: ColorDepth;
  /** OSC 8 hyperlinks. */
  readonly hyperlinks: boolean;
  /** Braille spinner glyphs render (legacy Windows console fonts lack them). */
  readonly braille: boolean;
  /** OSC 9;4 taskbar / tab progress. */
  readonly progress: boolean;
  /** Inline image protocol: probed live (DA1/Kitty) with safe half-block fallback. */
  readonly graphics?: TuiGraphicsCapability;
}

interface ToneSpec {
  readonly dark: Rgb;
  readonly light: Rgb;
  /** SGR foreground code at 16 colours (background = code + 10). 0 = terminal default. */
  readonly ansi: number;
}

/** Palette aligned with Meshrooms DESIGN.md (#285de5 accent, #182634 navy rail, #1f6f5c agent, #358573 live, #d49423 working). */
const TONES: Record<Tone, ToneSpec> = {
  canvas: { dark: [16, 20, 28], light: [248, 250, 252], ansi: 0 },
  text: { dark: [228, 234, 242], light: [32, 43, 59], ansi: 0 },
  strong: { dark: [244, 247, 252], light: [16, 24, 38], ansi: 0 },
  muted: { dark: [152, 164, 182], light: [86, 98, 116], ansi: 90 },
  faint: { dark: [96, 108, 126], light: [142, 154, 170], ansi: 90 },
  accent: { dark: [112, 156, 248], light: [40, 93, 229], ansi: 94 },
  accentSoft: { dark: [136, 172, 238], light: [35, 76, 153], ansi: 34 },
  user: { dark: [120, 198, 230], light: [24, 114, 156], ansi: 36 },
  agent: { dark: [92, 202, 172], light: [31, 111, 92], ansi: 32 },
  rail: { dark: [22, 32, 46], light: [24, 38, 52], ansi: 0 },
  railActive: { dark: [42, 60, 82], light: [48, 68, 88], ansi: 0 },
  railText: { dark: [236, 242, 248], light: [242, 246, 249], ansi: 0 },
  railMuted: { dark: [154, 168, 186], light: [188, 202, 218], ansi: 90 },
  success: { dark: [96, 196, 156], light: [41, 126, 94], ansi: 32 },
  warning: { dark: [232, 182, 86], light: [168, 112, 20], ansi: 33 },
  danger: { dark: [238, 126, 122], light: [168, 52, 46], ansi: 31 },
  onAccent: { dark: [16, 22, 34], light: [255, 255, 255], ansi: 30 },
  surface: { dark: [28, 36, 50], light: [238, 242, 248], ansi: 0 },
  surfaceHi: { dark: [40, 52, 72], light: [222, 230, 242], ansi: 0 },
  selection: { dark: [48, 72, 124], light: [198, 214, 248], ansi: 0 },
  synKeyword: { dark: [188, 162, 246], light: [122, 62, 186], ansi: 35 },
  synString: { dark: [148, 212, 158], light: [34, 128, 74], ansi: 32 },
  synComment: { dark: [110, 122, 142], light: [120, 132, 148], ansi: 90 },
  synNumber: { dark: [240, 174, 118], light: [176, 92, 24], ansi: 33 },
  synFunction: { dark: [126, 168, 246], light: [40, 93, 212], ansi: 34 },
};

const BRAND_STOPS: Record<ThemeMode, readonly Rgb[]> = {
  dark: [
    [91, 133, 242],
    [72, 168, 196],
    [82, 196, 162],
  ],
  light: [
    [40, 93, 229],
    [35, 116, 166],
    [31, 111, 92],
  ],
};

const RESET = "\x1b[0m";

export function detectTerminalCapabilities(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): TerminalCapabilities {
  const term = env["TERM"] ?? "";
  const program = env["TERM_PROGRAM"] ?? "";
  const windowsTerminal = Boolean(env["WT_SESSION"]);
  const noColor = Boolean(env["NO_COLOR"]) || term === "dumb";

  let depth: ColorDepth;
  if (noColor) depth = "none";
  else if (/truecolor|24bit/i.test(env["COLORTERM"] ?? "")) depth = "truecolor";
  else if (windowsTerminal || /^(iTerm\.app|vscode|WezTerm|ghostty|Hyper|rio|Tabby)$/i.test(program))
    depth = "truecolor";
  else if (/kitty|alacritty|ghostty|foot|wezterm|-direct/.test(term)) depth = "truecolor";
  else if (program === "Apple_Terminal") depth = "256";
  else if (platform === "win32") depth = "truecolor";
  else if (/256/.test(term)) depth = "256";
  else if (term === "linux" || term === "") depth = "16";
  else depth = "256";

  const legacyWindowsConsole = platform === "win32" && !windowsTerminal && program === "" && !env["ConEmuPID"];
  const forcedGraphics = (env["MESHROOMS_TUI_GRAPHICS"] ?? "").toLowerCase();
  let graphics: TuiGraphicsCapability;
  if (
    forcedGraphics === "kitty" ||
    forcedGraphics === "sixel" ||
    forcedGraphics === "halfblock" ||
    forcedGraphics === "none"
  ) {
    graphics = forcedGraphics;
  } else if (noColor || depth === "16") {
    graphics = "none";
  } else if (
    Boolean(env["KITTY_WINDOW_ID"]) ||
    Boolean(env["GHOSTTY_RESOURCES_DIR"]) ||
    Boolean(env["WEZTERM_EXECUTABLE"]) ||
    /kitty|ghostty|wezterm/i.test(`${term} ${program}`)
  ) {
    graphics = "kitty";
  } else {
    graphics = depth === "truecolor" || depth === "256" ? "halfblock" : "none";
  }
  return {
    depth,
    hyperlinks: !noColor && !legacyWindowsConsole && program !== "Apple_Terminal" && term !== "linux",
    braille: !legacyWindowsConsole && term !== "linux",
    progress: windowsTerminal || Boolean(env["ConEmuPID"]) || /ghostty/i.test(program),
    graphics,
  };
}

/** `COLORFGBG` ("15;0") is the only synchronous hint; the OSC 11 reply refines it later. */
export function detectThemeMode(env: Readonly<Record<string, string | undefined>> = process.env): ThemeMode {
  const forced = (env["MESHROOMS_TUI_THEME"] ?? "").toLowerCase();
  if (forced === "light" || forced === "dark") return forced;
  const background = Number.parseInt((env["COLORFGBG"] ?? "").split(";").at(-1) ?? "", 10);
  if (Number.isFinite(background)) return background === 7 || background === 15 ? "light" : "dark";
  return "dark";
}

/** Parse an OSC 10/11 colour reply body such as `rgb:1e1e/1e1e/2e2e` or `#1e1e2e`. */
export function parseOscColor(value: string): Rgb | undefined {
  const rgbMatch = /rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(value);
  if (rgbMatch) {
    const channel = (hex: string): number => Math.round((Number.parseInt(hex, 16) / (16 ** hex.length - 1)) * 255);
    return [channel(rgbMatch[1] ?? "0"), channel(rgbMatch[2] ?? "0"), channel(rgbMatch[3] ?? "0")];
  }
  const hexMatch = /#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(value);
  if (hexMatch) {
    return [
      Number.parseInt(hexMatch[1] ?? "0", 16),
      Number.parseInt(hexMatch[2] ?? "0", 16),
      Number.parseInt(hexMatch[3] ?? "0", 16),
    ];
  }
  return undefined;
}

export function relativeLuminance([r, g, b]: Rgb): number {
  const linear = (value: number): number => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function mixRgb(a: Rgb, b: Rgb, amount: number): Rgb {
  const t = Math.max(0, Math.min(1, amount));
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** Nearest xterm-256 index: the 6×6×6 cube or the 24-step grey ramp, whichever is closer. */
export function rgbTo256([r, g, b]: Rgb): number {
  const cubeStep = (value: number): number =>
    value < 48 ? 0 : value < 115 ? 1 : Math.min(5, Math.round((value - 55) / 40));
  const cubeValue = (step: number): number => (step === 0 ? 0 : 55 + step * 40);
  const cr = cubeStep(r);
  const cg = cubeStep(g);
  const cb = cubeStep(b);
  const cubeDistance = (r - cubeValue(cr)) ** 2 + (g - cubeValue(cg)) ** 2 + (b - cubeValue(cb)) ** 2;
  const grey = Math.round((r + g + b) / 3);
  const greyStep = Math.max(0, Math.min(23, Math.round((grey - 8) / 10)));
  const greyValue = 8 + greyStep * 10;
  const greyDistance = (r - greyValue) ** 2 + (g - greyValue) ** 2 + (b - greyValue) ** 2;
  return greyDistance < cubeDistance ? 232 + greyStep : 16 + 36 * cr + 6 * cg + cb;
}

export class TuiTheme {
  private mode: ThemeMode;
  private terminalMode: ThemeMode;
  private forcedMode: ThemeMode | undefined;
  private terminalBackground: Rgb | undefined;
  private background: Rgb | undefined;
  private surfaces:
    | { readonly surface: Rgb; readonly surfaceHi: Rgb; readonly selection: Rgb }
    | undefined;
  private readonly cache = new Map<string, string>();
  private detectedGraphics: TuiGraphicsCapability;
  private detectedCellSize: { readonly width: number; readonly height: number } = { width: 8, height: 16 };

  constructor(
    readonly capabilities: TerminalCapabilities,
    mode: ThemeMode,
    options: { readonly forced?: boolean } = {},
  ) {
    this.mode = mode;
    this.terminalMode = mode;
    this.forcedMode = options.forced ? mode : undefined;
    this.detectedGraphics =
      capabilities.graphics ??
      (capabilities.depth === "truecolor" || capabilities.depth === "256" ? "halfblock" : "none");
  }

  get graphics(): TuiGraphicsCapability {
    return this.detectedGraphics;
  }

  get cellSize(): { readonly width: number; readonly height: number } {
    return this.detectedCellSize;
  }

  get backgroundRgb(): Rgb {
    if (this.paintCanvas) return TONES.canvas[this.mode];
    return this.background ?? TONES.canvas[this.mode];
  }

  /** True when user explicitly picked a theme polarity that differs from the terminal's own background. */
  get paintCanvas(): boolean {
    return this.rich && this.forcedMode !== undefined && this.forcedMode !== this.terminalMode;
  }

  adoptGraphics(protocol: TuiGraphicsCapability): boolean {
    if (this.capabilities.depth === "none") return false;
    if (this.detectedGraphics === "kitty" && protocol === "sixel") return false;
    if (this.detectedGraphics === protocol) return false;
    this.detectedGraphics = protocol;
    return true;
  }

  adoptCellSize(width: number, height: number): boolean {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 4 || height < 6 || width > 64 || height > 128) {
      return false;
    }
    if (this.detectedCellSize.width === width && this.detectedCellSize.height === height) return false;
    this.detectedCellSize = { width, height };
    return true;
  }

  get color(): boolean {
    return this.capabilities.depth !== "none";
  }

  get rich(): boolean {
    return this.capabilities.depth === "truecolor" || this.capabilities.depth === "256";
  }

  get light(): boolean {
    return this.mode === "light";
  }

  get themeMode(): ThemeMode {
    return this.mode;
  }

  setMode(mode: ThemeMode | "auto"): void {
    if (mode === "auto") {
      this.forcedMode = undefined;
      if (this.terminalBackground) {
        this.adoptBackground(this.terminalBackground);
      } else {
        this.mode = this.terminalMode;
        this.background = undefined;
        this.surfaces = undefined;
        this.cache.clear();
      }
      return;
    }
    this.forcedMode = mode;
    this.mode = mode;
    if (mode === this.terminalMode && this.terminalBackground) {
      this.deriveSurfaces(this.terminalBackground);
    } else {
      this.background = undefined;
      this.surfaces = undefined;
    }
    this.cache.clear();
  }

  adoptBackground(background: Rgb): void {
    this.terminalBackground = background;
    this.terminalMode = relativeLuminance(background) > 0.4 ? "light" : "dark";
    if (this.forcedMode && this.forcedMode !== this.terminalMode) {
      this.cache.clear();
      return;
    }
    this.mode = this.terminalMode;
    this.deriveSurfaces(background);
    this.cache.clear();
  }

  private deriveSurfaces(background: Rgb): void {
    this.background = background;
    const ink: Rgb = this.mode === "dark" ? [196, 214, 255] : [24, 38, 52];
    this.surfaces = {
      surface: mixRgb(background, ink, 0.08),
      surfaceHi: mixRgb(background, ink, 0.16),
      selection: mixRgb(background, TONES.accent[this.mode], 0.30),
    };
  }

  rgb(tone: Tone): Rgb {
    if (this.surfaces && (tone === "surface" || tone === "surfaceHi" || tone === "selection")) {
      return this.surfaces[tone];
    }
    return TONES[tone][this.mode];
  }

  brand(position: number): Rgb {
    const stops = BRAND_STOPS[this.mode];
    const clamped = Math.max(0, Math.min(1, position));
    const scaled = clamped * (stops.length - 1);
    const index = Math.min(stops.length - 2, Math.floor(scaled));
    return mixRgb(stops[index] ?? [0, 0, 0], stops[index + 1] ?? [0, 0, 0], scaled - index);
  }

  open(style: Style | undefined): string {
    if (!this.color) return "";
    const effective: Style | undefined = this.paintCanvas
      ? { fg: style?.fg ?? "text", bg: style?.bg ?? "canvas", ...style }
      : style;
    if (!effective) return "";
    const key = `${this.paintCanvas ? "C" : "N"}|${styleKey(effective)}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const codes: string[] = [];
    if (effective.bold) codes.push("1");
    if (effective.dim) codes.push("2");
    if (effective.italic) codes.push("3");
    if (effective.underline) codes.push("4");
    if (effective.inverse) codes.push("7");
    if (effective.fg !== undefined) this.pushColor(codes, effective.fg, false);
    if (effective.bg !== undefined) this.pushColor(codes, effective.bg, true);
    const sequence = codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
    this.cache.set(key, sequence);
    return sequence;
  }

  paint(text: string, style: Style | undefined): string {
    if (!text) return "";
    const open = this.open(style);
    return open ? `${open}${text}${RESET}` : text;
  }

  private pushColor(codes: string[], color: Tone | Rgb, background: boolean): void {
    const tone = typeof color === "string" ? color : undefined;
    if (this.capabilities.depth === "16") {
      const ansi = tone ? TONES[tone].ansi : 0;
      if (ansi === 0 || (background && tone !== "accent" && tone !== "warning" && tone !== "danger")) return;
      codes.push(String(background ? ansi + 10 : ansi));
      return;
    }
    if (tone === "text" && !background && !this.paintCanvas) return;
    const rgb = tone ? this.rgb(tone) : (color as Rgb);
    if (this.capabilities.depth === "256") codes.push(background ? "48" : "38", "5", String(rgbTo256(rgb)));
    else codes.push(background ? "48" : "38", "2", String(rgb[0]), String(rgb[1]), String(rgb[2]));
  }
}

export const RESET_SGR = RESET;

function styleKey(style: Style): string {
  const color = (value: Tone | Rgb | undefined): string =>
    value === undefined ? "" : typeof value === "string" ? value : value.join(",");
  return [
    color(style.fg),
    color(style.bg),
    style.bold ? "b" : "",
    style.dim ? "d" : "",
    style.italic ? "i" : "",
    style.underline ? "u" : "",
    style.inverse ? "v" : "",
  ].join("|");
}

// ── Out-of-band terminal features ───────────────────────────────────────────

export const QUERY_BACKGROUND = "\x1b]11;?\x1b\\";
export const QUERY_DA1 = "\x1b[c";
export const QUERY_KITTY_GRAPHICS = "\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
export const QUERY_CELL_SIZE = "\x1b[16t";

export function da1SupportsSixel(params: readonly number[]): boolean {
  return params.includes(4);
}

export function isKittyGraphicsReplyOk(data: string): boolean {
  return /^G(?:[^;]*i=31[^;]*);OK\b/.test(data);
}

export const SYNC_BEGIN = "\x1b[?2026h";
export const SYNC_END = "\x1b[?2026l";

export function hyperlinkOpen(url: string): string {
  const safe = Array.from(url)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 32 && code !== 127;
    })
    .join("");
  return `\x1b]8;;${safe}\x1b\\`;
}

export const HYPERLINK_CLOSE = "\x1b]8;;\x1b\\";

/** Remove C0 and C1 control characters so untrusted room text can never emit escape sequences. */
export function terminalSafeText(text: string): string {
  const len = text.length;
  let clean = true;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      clean = false;
      break;
    }
  }
  if (clean) return text;
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x1f && (code < 0x7f || code > 0x9f)) out += ch;
  }
  return out;
}

export function clipboardSequence(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

export type ProgressState = "clear" | "busy" | "error";

export function progressSequence(state: ProgressState): string {
  if (state === "busy") return "\x1b]9;4;3;0\x07";
  if (state === "error") return "\x1b]9;4;2;100\x07";
  return "\x1b]9;4;0;0\x07";
}
