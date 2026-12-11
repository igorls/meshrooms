/**
 * Terminal input filter for the Meshrooms TUI.
 *
 * Node's `keypress` emitter often **splits** multi-byte ANSI sequences across
 * events. With mouse tracking enabled, a click arrives as something like
 * `\x1b[<0;42;12M` — but as separate keypresses: ESC, then `[`, `<`, `0`, …
 * Without buffering, the printable fragments land in the composer as garbage
 * and make selection/copy feel broken.
 *
 * This filter:
 *   1. Accumulates incomplete ESC/CSI sequences until complete or timed out
 *   2. Classifies complete mouse reports (wheel vs click) and swallows clicks
 *   3. Handles bracketed paste so pastes insert as one text block
 *   4. Never emits a partial escape as printable text
 */

export interface KeypressInfo {
  readonly name?: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
  readonly sequence?: string;
}

export type FilteredInput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "key"; readonly sequence: string; readonly key: KeypressInfo }
  | { readonly kind: "wheel"; readonly direction: "up" | "down"; readonly x?: number; readonly y?: number }
  | { readonly kind: "mouse"; readonly mouse: MouseInput }
  | { readonly kind: "focus"; readonly focused: boolean }
  | { readonly kind: "osc"; readonly data: string }
  | { readonly kind: "apc"; readonly data: string }
  | { readonly kind: "da1"; readonly params: readonly number[] }
  | { readonly kind: "cell-size"; readonly width: number; readonly height: number }
  | { readonly kind: "paste"; readonly text: string }
  | { readonly kind: "ignore" };

/** One pointer report. Coordinates are 1-based terminal cells. */
export interface MouseInput {
  readonly action: "down" | "up" | "move" | "drag";
  readonly button: "left" | "middle" | "right" | "none";
  readonly x: number;
  readonly y: number;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
}

/** Incomplete-escape flush delay — long enough for slow hosts, short enough to feel snappy. */
const ESC_TIMEOUT_MS = 50;

/**
 * True when every code point is a printable (non-control) character.
 * Rejects ESC and other C0 controls so partial CSI can never sneak in.
 */
export function isPrintableSequence(sequence: string): boolean {
  if (!sequence) return false;
  // Fast reject: any ANSI introducer or C0 control.
  if (/[\x00-\x1f\x7f]/.test(sequence)) return false;
  return Array.from(sequence).every((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && codePoint >= 32 && codePoint !== 127;
  });
}

/**
 * Does `buf` look like a still-growing (incomplete) escape sequence?
 * Used to decide whether to wait for more bytes vs. abandon.
 */
export function isIncompleteEscape(buf: string): boolean {
  if (!buf.startsWith("\x1b")) return false;
  if (buf === "\x1b") return true;
  if (buf === "\x1b[") return true;
  if (buf === "\x1bO") return true;

  // OSC (terminal replies such as the background colour): runs to BEL or ST.
  if (buf.startsWith("\x1b]")) {
    return !buf.includes("\x07") && !buf.includes("\x1b\\");
  }

  // APC (Kitty graphics query replies): runs to ST (ESC \).
  if (buf.startsWith("\x1b_")) {
    return !buf.includes("\x1b\\");
  }

  // SGR mouse: ESC [ < btn ; x ; y M/m
  if (buf.startsWith("\x1b[<")) {
    return !/^\x1b\[<\d+;\d+;\d+[Mm]/.test(buf);
  }

  // X10 mouse: ESC [ M + 3 payload bytes
  if (buf.startsWith("\x1b[M")) {
    return buf.length < 6;
  }

  // SS3 (ESC O A): need one final byte
  if (buf.startsWith("\x1bO")) {
    return buf.length < 3;
  }

  // Generic CSI: ESC [ parameter/intermediate bytes (0x20–0x3F) up to a final byte (0x40–0x7E).
  // Judge the first sequence only: a chunk often carries several keys and the
  // text typed after them ("ESC [ C !"), and its last byte says nothing about
  // whether the first sequence is complete.
  if (buf.startsWith("\x1b[")) {
    for (let i = 2; i < buf.length; i++) {
      const code = buf.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return false;
      // Unexpected byte — treat as complete so we can discard safely
      if (code < 0x20 || code > 0x3f) return false;
    }
    return true;
  }

  // ESC + single char (meta/alt) — incomplete only while we have just ESC
  return buf.length < 2;
}

interface ParsedEscape {
  readonly length: number;
  readonly kind:
    | "mouse"
    | "wheel"
    | "paste-start"
    | "paste-end"
    | "focus"
    | "osc"
    | "apc"
    | "da1"
    | "cell-size"
    | "csi"
    | "ss3"
    | "alt"
    | "ignore";
  readonly direction?: "up" | "down";
  readonly keyName?: string;
  readonly mouse?: MouseInput;
  readonly focused?: boolean;
  readonly data?: string;
  readonly da1Params?: readonly number[];
  readonly cellSize?: { readonly width: number; readonly height: number };
}

/**
 * Parse one complete escape sequence at the start of `buf`, or `null` if incomplete.
 * On garbage after ESC, consumes the ESC alone as ignore so we unstick.
 */
export function parseEscapePrefix(buf: string): ParsedEscape | null {
  if (!buf.startsWith("\x1b")) return null;
  if (isIncompleteEscape(buf)) return null;

  // OSC reply: ESC ] … terminated by BEL or ST (ESC \)
  if (buf.startsWith("\x1b]")) {
    const bel = buf.indexOf("\x07");
    const st = buf.indexOf("\x1b\\");
    const useBel = bel >= 0 && (st < 0 || bel < st);
    const end = useBel ? bel : st;
    return { length: end + (useBel ? 1 : 2), kind: "osc", data: buf.slice(2, end) };
  }

  // APC reply (Kitty graphics protocol): ESC _ … ST (ESC \)
  if (buf.startsWith("\x1b_")) {
    const st = buf.indexOf("\x1b\\");
    if (st >= 0) return { length: st + 2, kind: "apc", data: buf.slice(2, st) };
    return null;
  }

  // SGR mouse (1006)
  const sgr = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(buf);
  if (sgr) {
    const button = Number.parseInt(sgr[1] ?? "0", 10);
    const x = Number.parseInt(sgr[2] ?? "1", 10);
    const y = Number.parseInt(sgr[3] ?? "1", 10);
    const length = sgr[0].length;
    // Wheel: bit 6 set; low bits 0 = up, 1 = down (button 64/65)
    if (button & 64) {
      const direction = (button & 3) === 0 ? "up" : "down";
      return { length, kind: "wheel", direction, mouse: mouseInput("move", button, x, y) };
    }
    const released = sgr[4] === "m";
    const motion = (button & 32) !== 0;
    const held = (button & 3) !== 3;
    const action = released ? "up" : motion ? (held ? "drag" : "move") : "down";
    return { length, kind: "mouse", mouse: mouseInput(action, button, x, y) };
  }

  // X10/legacy mouse: ESC [ M Cb Cx Cy  (coords are raw bytes)
  if (buf.startsWith("\x1b[M") && buf.length >= 6) {
    const cb = buf.charCodeAt(3) - 32;
    if (cb & 64) {
      const direction = (cb & 3) === 0 ? "up" : "down";
      return { length: 6, kind: "wheel", direction };
    }
    return { length: 6, kind: "mouse" };
  }

  // Bracketed paste markers
  if (buf.startsWith("\x1b[200~")) return { length: 6, kind: "paste-start" };
  if (buf.startsWith("\x1b[201~")) return { length: 6, kind: "paste-end" };

  // Focus in/out (1004)
  if (buf.startsWith("\x1b[I") || buf.startsWith("\x1b[O")) {
    return { length: 3, kind: "focus", focused: buf.startsWith("\x1b[I") };
  }

  // SS3 cursor keys: ESC O A/B/C/D/H/F
  if (buf.startsWith("\x1bO") && buf.length >= 3) {
    const ch = buf[2];
    const names: Record<string, string> = {
      A: "up",
      B: "down",
      C: "right",
      D: "left",
      H: "home",
      F: "end",
    };
    return { length: 3, kind: "ss3", keyName: names[ch ?? ""] };
  }

  // Primary Device Attributes reply: ESC [ ? <p1>;<p2>;... c (e.g. ;4; = Sixel)
  const da1 = /^\x1b\[\?([\d;]*)c/.exec(buf);
  if (da1) {
    const params = (da1[1] ?? "")
      .split(";")
      .filter(Boolean)
      .map((item) => Number.parseInt(item, 10))
      .filter((num) => Number.isFinite(num));
    return { length: da1[0].length, kind: "da1", da1Params: params };
  }

  // Cell pixel size reply (CSI 16 t): ESC [ 6 ; <height> ; <width> t
  const cellSize = /^\x1b\[6;(\d+);(\d+)t/.exec(buf);
  if (cellSize) {
    const height = Number.parseInt(cellSize[1] ?? "0", 10);
    const width = Number.parseInt(cellSize[2] ?? "0", 10);
    return { length: cellSize[0].length, kind: "cell-size", cellSize: { width, height } };
  }

  // Generic CSI: take through final byte
  if (buf.startsWith("\x1b[")) {
    for (let i = 2; i < buf.length; i++) {
      const code = buf.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) {
        const raw = buf.slice(0, i + 1);
        // Map common cursor/navigation CSI to key names so callers can reuse key handling
        const keyName = csiKeyName(raw);
        return { length: i + 1, kind: "csi", keyName };
      }
    }
    return null;
  }

  // ESC + one char (alt-key) or lone ESC that timed out (length 1 handled by flush)
  if (buf.length >= 2) {
    return { length: 2, kind: "alt" };
  }

  return { length: 1, kind: "ignore" };
}

function mouseInput(action: MouseInput["action"], code: number, x: number, y: number): MouseInput {
  const low = code & 3;
  return {
    action,
    button: low === 0 ? "left" : low === 1 ? "middle" : low === 2 ? "right" : "none",
    x,
    y,
    shift: (code & 4) !== 0,
    alt: (code & 8) !== 0,
    ctrl: (code & 16) !== 0,
  };
}

function csiKeyName(raw: string): string | undefined {
  // ESC [ A/B/C/D  or ESC [ 1;N A etc.
  if (/\x1b\[(?:\d+;)?\d*A$/.test(raw)) return "up";
  if (/\x1b\[(?:\d+;)?\d*B$/.test(raw)) return "down";
  if (/\x1b\[(?:\d+;)?\d*C$/.test(raw)) return "right";
  if (/\x1b\[(?:\d+;)?\d*D$/.test(raw)) return "left";
  if (/\x1b\[(?:\d+;)?\d*[HF]$/.test(raw)) return raw.endsWith("H") ? "home" : "end";
  if (/\x1b\[(?:\d+;)?5~$/.test(raw) || /\x1b\[5~$/.test(raw)) return "pageup";
  if (/\x1b\[(?:\d+;)?6~$/.test(raw) || /\x1b\[6~$/.test(raw)) return "pagedown";
  if (/\x1b\[3~$/.test(raw)) return "delete";
  if (/\x1b\[Z$/.test(raw)) return "tab"; // shift+tab often
  return undefined;
}

/**
 * Stateful filter: feed each keypress; receive zero or more high-level actions.
 * Call `dispose()` when the input loop ends to clear timers.
 */
export class TerminalInputFilter {
  private buf = "";
  private pasteMode = false;
  private pasteBuf = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onFlush: ((events: readonly FilteredInput[]) => void) | null;

  /**
   * @param onFlush optional async delivery when a timed-out incomplete ESC is abandoned
   *                (usually the input loop re-drives the same handler). Prefer
   *                synchronous `push()` results for normal paths; flush is rare.
   */
  constructor(onFlush?: (events: readonly FilteredInput[]) => void) {
    this.onFlush = onFlush ?? null;
  }

  dispose(): void {
    this.clearTimer();
    this.buf = "";
    this.pasteMode = false;
    this.pasteBuf = "";
  }

  /**
   * Feed one keypress chunk. Returns the events ready immediately.
   * Incomplete escapes stay buffered; a lone ESC times out as Escape, longer fragments are abandoned.
   */
  push(sequence: string, key: KeypressInfo = {}): FilteredInput[] {
    const chunk = sequence || key.sequence || "";
    if (!chunk && !key.name && !key.ctrl && !key.meta) return [];

    if (this.pasteMode) {
      return this.pushPaste(chunk);
    }

    // readline names complete paste markers too. Consume them before its
    // named-key fast path so pasted digits / Enter cannot activate a dialog.
    if (this.buf.length === 0 && (chunk.startsWith("\x1b[200~") || chunk.startsWith("\x1b[201~"))) {
      this.buf = chunk;
      return this.drain();
    }

    // Prefer readline's fully-parsed keys (preserves ctrl/shift/meta) when we
    // are not mid-buffer and the chunk is not an incomplete ESC fragment.
    // Torn mouse CSI arrives as ESC then `[` `<` … without a key name — those
    // must go through the escape buffer so `[` never reaches the composer.
    if (this.buf.length === 0 && (key.name || key.ctrl || key.meta)) {
      // Bare ESC with an already-resolved name (readline "escape") must pass
      // through — otherwise we buffer it as an incomplete CSI and the timeout
      // path used to swallow it, breaking Esc-to-dismiss on approvals.
      if (key.name === "escape") {
        return [{ kind: "key", sequence: chunk || "\x1b", key: { ...key, name: "escape" } }];
      }
      const incompleteEsc = chunk.startsWith("\x1b") && isIncompleteEscape(chunk);
      if (!incompleteEsc) {
        return [{ kind: "key", sequence: chunk, key }];
      }
    }

    // Continue or start an escape buffer when we see ESC or already buffering.
    if (this.buf.length > 0 || chunk.startsWith("\x1b")) {
      this.buf += chunk;
      return this.drain();
    }

    if (isPrintableSequence(chunk)) {
      return [{ kind: "text", text: chunk }];
    }

    // Non-printable non-escape (e.g. bare DEL) — ignore or map
    if (chunk === "\x7f" || chunk === "\b") {
      return [{ kind: "key", sequence: chunk, key: { ...key, name: key.name ?? "backspace" } }];
    }
    if (chunk === "\r" || chunk === "\n") {
      return [{ kind: "key", sequence: chunk, key: { ...key, name: key.name ?? "return" } }];
    }
    if (chunk === "\t") {
      return [{ kind: "key", sequence: chunk, key: { ...key, name: key.name ?? "tab" } }];
    }

    return [{ kind: "ignore" }];
  }

  private pushPaste(chunk: string): FilteredInput[] {
    this.pasteBuf += chunk;
    const endMarker = "\x1b[201~";
    const end = this.pasteBuf.indexOf(endMarker);
    if (end < 0) return [];

    const text = this.pasteBuf.slice(0, end);
    const rest = this.pasteBuf.slice(end + endMarker.length);
    this.pasteBuf = "";
    this.pasteMode = false;

    const out: FilteredInput[] = [];
    if (text.length > 0) out.push({ kind: "paste", text });
    if (rest.length > 0) out.push(...this.push(rest, {}));
    return out;
  }

  private drain(): FilteredInput[] {
    const out: FilteredInput[] = [];

    while (this.buf.length > 0) {
      if (!this.buf.startsWith("\x1b")) {
        const nextEsc = this.buf.indexOf("\x1b");
        const text = nextEsc === -1 ? this.buf : this.buf.slice(0, nextEsc);
        this.buf = nextEsc === -1 ? "" : this.buf.slice(nextEsc);
        // Never emit leftover junk between sequences as text — it is almost
        // always a torn CSI fragment. Only emit if it is clean printable AND
        // we are sure it is not mid-escape (handled by startsWith check).
        if (isPrintableSequence(text) && !/[\[\]<>;~^]/.test(text)) {
          out.push({ kind: "text", text });
        }
        continue;
      }

      if (isIncompleteEscape(this.buf)) {
        this.armTimer();
        break;
      }

      const parsed = parseEscapePrefix(this.buf);
      if (!parsed) {
        this.armTimer();
        break;
      }

      this.clearTimer();
      this.buf = this.buf.slice(parsed.length);

      switch (parsed.kind) {
        case "wheel":
          if (parsed.direction) {
            out.push({ kind: "wheel", direction: parsed.direction, x: parsed.mouse?.x, y: parsed.mouse?.y });
          } else out.push({ kind: "ignore" });
          break;
        case "mouse":
          // Legacy X10 reports carry no usable coordinates here; SGR ones do.
          if (parsed.mouse) out.push({ kind: "mouse", mouse: parsed.mouse });
          else out.push({ kind: "ignore" });
          break;
        case "focus":
          out.push({ kind: "focus", focused: parsed.focused === true });
          break;
        case "osc":
          out.push({ kind: "osc", data: parsed.data ?? "" });
          break;
        case "apc":
          out.push({ kind: "apc", data: parsed.data ?? "" });
          break;
        case "da1":
          out.push({ kind: "da1", params: parsed.da1Params ?? [] });
          break;
        case "cell-size":
          if (parsed.cellSize && parsed.cellSize.width > 0 && parsed.cellSize.height > 0) {
            out.push({ kind: "cell-size", width: parsed.cellSize.width, height: parsed.cellSize.height });
          } else out.push({ kind: "ignore" });
          break;
        case "ignore":
        case "alt":
          out.push({ kind: "ignore" });
          break;
        case "paste-start":
          this.pasteMode = true;
          if (this.buf.length > 0) {
            out.push(...this.pushPaste(this.buf));
            this.buf = "";
          }
          break;
        case "paste-end":
          // Spurious end while not in paste mode
          out.push({ kind: "ignore" });
          break;
        case "csi":
        case "ss3":
          out.push({
            kind: "key",
            sequence: "",
            key: parsed.keyName ? { name: parsed.keyName } : {},
          });
          break;
      }
    }

    return out;
  }

  private armTimer(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      const pending = this.buf;
      this.buf = "";
      // A lone ESC (no follow-up CSI bytes) is the Escape key — emit it so
      // approval leave-pending / menu cancel keep working. Longer incomplete
      // sequences are still abandoned so torn mouse CSI cannot leak.
      if (pending === "\x1b") {
        this.onFlush?.([{ kind: "key", sequence: "\x1b", key: { name: "escape" } }]);
      } else {
        this.onFlush?.([{ kind: "ignore" }]);
      }
    }, ESC_TIMEOUT_MS);
    // Don't keep the process alive solely for this timer.
    if (typeof this.timer === "object" && this.timer !== null && "unref" in this.timer) {
      (this.timer as NodeJS.Timeout).unref?.();
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** ANSI enable/disable sequences for mouse + bracketed paste on the TUI. */
export const TERMINAL_PASTE_ENABLE = "\x1b[?2004h";
export const TERMINAL_PASTE_DISABLE = "\x1b[?2004l";
export const TERMINAL_MOUSE_ENABLE = `\x1b[?1000h\x1b[?1006h${TERMINAL_PASTE_ENABLE}`;
export const TERMINAL_MOUSE_DISABLE = `\x1b[?1000l\x1b[?1006l${TERMINAL_PASTE_DISABLE}`;
/**
 * Pointer tracking for clickable interfaces: press/release (1000), drag (1002),
 * hover (1003) and SGR coordinates (1006). Terminals that lack a mode ignore it.
 */
export const TERMINAL_POINTER_ENABLE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h";
export const TERMINAL_POINTER_DISABLE = "\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1006l";
/**
 * Kitty keyboard protocol, "disambiguate" level only. With it a terminal
 * reports modified keys it otherwise cannot tell apart, which is what makes
 * Shift+Enter distinct from Enter (`CSI 13 ; 2 u`). The push/pop pair restores
 * whatever the shell had. Terminals without the protocol ignore both.
 */
export const TERMINAL_KEYS_ENABLE = "\x1b[>1u";
export const TERMINAL_KEYS_DISABLE = "\x1b[<u";
/** Focus in/out reports (1004). */
export const TERMINAL_FOCUS_ENABLE = "\x1b[?1004h";
export const TERMINAL_FOCUS_DISABLE = "\x1b[?1004l";

// ── Direct byte decoder ─────────────────────────────────────────────────────

/** How long a lone ESC waits for the rest of a sequence before it counts as the Escape key. */
const RAW_ESC_TIMEOUT_MS = 40;

const CSI_TILDE_KEYS: Record<number, string> = {
  1: "home",
  2: "insert",
  3: "delete",
  4: "end",
  5: "pageup",
  6: "pagedown",
  7: "home",
  8: "end",
  11: "f1",
  12: "f2",
  13: "f3",
  14: "f4",
  15: "f5",
  17: "f6",
  18: "f7",
  19: "f8",
  20: "f9",
  21: "f10",
  23: "f11",
  24: "f12",
};

const CSI_LETTER_KEYS: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

type KeyModifiers = Pick<KeypressInfo, "shift" | "meta" | "ctrl">;

function keyModifiers(code: number): KeyModifiers {
  const bits = Math.max(0, code - 1);
  return { shift: (bits & 1) !== 0, meta: (bits & 2) !== 0, ctrl: (bits & 4) !== 0 };
}

/** Name a key by character code, as kitty (`CSI code ; mods u`) and xterm (`CSI 27 ; mods ; code ~`) report it. */
function keyFromCodePoint(code: number, mods: KeyModifiers): KeypressInfo {
  if (code === 13) return { name: "return", ...mods };
  if (code === 9) return { name: "tab", ...mods };
  if (code === 27) return { name: "escape", ...mods };
  if (code === 127 || code === 8) return { name: "backspace", ...mods };
  if (code === 32) return { name: "space", sequence: " ", ...mods };
  const char = String.fromCodePoint(code);
  return { name: char.toLowerCase(), sequence: char, ...mods };
}

/**
 * Decode one complete CSI or SS3 key sequence, modifiers included:
 * `ESC [ 1 ; 5 C` is ctrl+right, `ESC [ 3 ~` delete, `ESC [ 13 ; 2 u` shift+enter.
 */
export function parseCsiKey(raw: string): KeypressInfo {
  if (raw.startsWith("\x1bO")) {
    const name = CSI_LETTER_KEYS[raw[2] ?? ""];
    return name ? { name } : {};
  }
  // Linux console function keys: ESC [ [ A … E
  const linux = /^\x1b\[\[([A-E])$/.exec(raw);
  if (linux) return { name: `f${"ABCDE".indexOf(linux[1] ?? "A") + 1}` };

  const match = /^\x1b\[([\d;:]*)([A-Za-z~])$/.exec(raw);
  if (!match) return {};
  const params = (match[1] ?? "").split(";").map((part) => Number.parseInt(part, 10));
  const final = match[2] ?? "";
  const first = Number.isFinite(params[0]) ? (params[0] ?? 1) : 1;
  const second = Number.isFinite(params[1]) ? (params[1] ?? 1) : 1;

  if (final === "Z") return { name: "tab", shift: true };
  if (final === "u") return keyFromCodePoint(first, keyModifiers(second));
  if (final === "~") {
    if (first === 27 && Number.isFinite(params[2])) return keyFromCodePoint(params[2] ?? 0, keyModifiers(second));
    const name = CSI_TILDE_KEYS[first];
    return name ? { name, ...keyModifiers(second) } : {};
  }
  const name = CSI_LETTER_KEYS[final];
  return name ? { name, ...keyModifiers(second) } : {};
}

/**
 * Decodes terminal input straight from stdin bytes.
 *
 * The readline keypress parser holds a lone ESC for 500 ms before reporting
 * it, tears mouse reports into single characters, and drops key modifiers it
 * does not know. Reading the bytes directly makes Escape answer in
 * {@link RAW_ESC_TIMEOUT_MS}, keeps pointer reports whole, and understands
 * modified keys (ctrl+arrow, shift+enter where the terminal reports it).
 */
export class TerminalInputDecoder {
  private buf = "";
  private pasting = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly utf8 = new TextDecoder("utf-8");

  constructor(private readonly emit: (events: readonly FilteredInput[]) => void) {}

  dispose(): void {
    this.clearTimer();
    this.buf = "";
    this.pasting = false;
  }

  feed(chunk: Uint8Array | string): void {
    this.buf += typeof chunk === "string" ? chunk : this.utf8.decode(chunk, { stream: true });
    const events = this.drain();
    if (events.length > 0) this.emit(events);
  }

  private drain(): FilteredInput[] {
    const out: FilteredInput[] = [];
    this.clearTimer();

    while (this.buf.length > 0) {
      if (this.pasting) {
        const end = this.buf.indexOf("\x1b[201~");
        if (end < 0) break; // the rest of the paste is still on its way
        const text = this.buf.slice(0, end).replace(/\r\n?/g, "\n");
        this.buf = this.buf.slice(end + 6);
        this.pasting = false;
        if (text) out.push({ kind: "paste", text });
        continue;
      }

      if (!this.buf.startsWith("\x1b")) {
        const next = this.buf.indexOf("\x1b");
        const run = next < 0 ? this.buf : this.buf.slice(0, next);
        this.buf = next < 0 ? "" : this.buf.slice(next);
        decodePlain(run, out);
        continue;
      }

      if (isIncompleteEscape(this.buf)) {
        this.armTimer();
        break;
      }
      const parsed = parseEscapePrefix(this.buf);
      if (!parsed) {
        this.armTimer();
        break;
      }
      const raw = this.buf.slice(0, parsed.length);
      this.buf = this.buf.slice(parsed.length);

      switch (parsed.kind) {
        case "wheel":
          if (parsed.direction) {
            out.push({ kind: "wheel", direction: parsed.direction, x: parsed.mouse?.x, y: parsed.mouse?.y });
          }
          break;
        case "mouse":
          if (parsed.mouse) out.push({ kind: "mouse", mouse: parsed.mouse });
          break;
        case "focus":
          out.push({ kind: "focus", focused: parsed.focused === true });
          break;
        case "osc":
          out.push({ kind: "osc", data: parsed.data ?? "" });
          break;
        case "apc":
          out.push({ kind: "apc", data: parsed.data ?? "" });
          break;
        case "da1":
          out.push({ kind: "da1", params: parsed.da1Params ?? [] });
          break;
        case "cell-size":
          if (parsed.cellSize && parsed.cellSize.width > 0 && parsed.cellSize.height > 0) {
            out.push({ kind: "cell-size", width: parsed.cellSize.width, height: parsed.cellSize.height });
          } else out.push({ kind: "ignore" });
          break;
        case "paste-start":
          this.pasting = true;
          break;
        case "csi":
        case "ss3": {
          const key = parseCsiKey(raw);
          if (key.name) out.push({ kind: "key", sequence: key.sequence ?? "", key });
          break;
        }
        case "alt": {
          // ESC + character: the Alt/Option modifier.
          const inner: FilteredInput[] = [];
          decodePlain(raw.slice(1), inner);
          const first = inner[0];
          if (first?.kind === "key") out.push({ ...first, key: { ...first.key, meta: true } });
          else if (first?.kind === "text") {
            out.push({ kind: "key", sequence: first.text, key: { name: first.text.toLowerCase(), meta: true } });
          }
          break;
        }
        default:
          break;
      }
    }
    return out;
  }

  private armTimer(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      const pending = this.buf;
      this.buf = "";
      // Nothing followed the ESC: it was the Escape key. A longer fragment is a
      // sequence cut off mid-flight and is dropped, never typed into the draft.
      if (pending === "\x1b") this.emit([{ kind: "key", sequence: "\x1b", key: { name: "escape" } }]);
    }, RAW_ESC_TIMEOUT_MS);
    if (typeof this.timer === "object" && this.timer !== null && "unref" in this.timer) {
      (this.timer as NodeJS.Timeout).unref?.();
    }
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}

/** Plain bytes: printable runs become text, control bytes become named keys. */
function decodePlain(run: string, out: FilteredInput[]): void {
  let text = "";
  const flush = (): void => {
    if (text) out.push({ kind: "text", text });
    text = "";
  };
  for (const char of run) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) {
      text += char;
      continue;
    }
    flush();
    if (code === 13) out.push({ kind: "key", sequence: char, key: { name: "return" } });
    else if (code === 9) out.push({ kind: "key", sequence: char, key: { name: "tab" } });
    else if (code === 127 || code === 8) out.push({ kind: "key", sequence: char, key: { name: "backspace" } });
    else if (code >= 1 && code <= 26) {
      out.push({ kind: "key", sequence: char, key: { name: String.fromCharCode(code + 96), ctrl: true } });
    }
  }
  flush();
}
