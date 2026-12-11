/**
 * The app's side of a card's frame (#407).
 *
 * The frame loads the `/artifact-frame` shell, which asks for its document over a one-time port. This hands it the
 * card document once, then accepts one private port from the card's own script, checked by where the message came
 * from, its opaque origin and a nonce made for this frame. Over that port only two things are read: the card's height
 * and that it is ready. The only thing sent is a theme switch. Nothing is ever posted to the frame's window. A port
 * that carries anything a card's own script does not send, more of it than that script sends, or messages that take
 * the page long to read, is closed and the card fails.
 */
import { HTML_ARTIFACT_BRIDGE_CHANNEL, type ArtifactTheme } from '../../documents/html-artifact/html-artifact-csp';
import { scheduleTimeout } from '../../../../platform/timers';
import { CARD_CHANNEL, type CardUiVars } from './card-document';

/** How long the frame has to ask for its document before the card counts as failed. */
export const CARD_FRAME_TIMEOUT_MS = 10_000;
/**
 * Messages the card's port may carry in a second. The card's own script sends about ten; past this the port has been
 * taken over, so it is closed and the card fails, as the documents bridge does.
 */
export const CARD_PORT_MAX_MESSAGES_PER_SECOND = 60;
/**
 * The time the page may spend reading a card's messages in a second. The card's own messages are a few bytes and read
 * in well under a millisecond; a port that costs more is carrying something else.
 */
export const CARD_PORT_MAX_READ_MS_PER_SECOND = 20;

export interface CardFrameHostOptions {
  readonly window: Window;
  readonly srcdoc: string;
  readonly nonce: string;
  readonly onHeight: (px: number) => void;
  readonly onReady: () => void;
  /** `delivered` says whether the frame had been handed its document: false means the shell never asked for it. */
  readonly onFailed: (delivered: boolean) => void;
  readonly timeoutMs?: number;
}

export class CardFrameHost {
  private target: Window | null = null;
  private port: MessagePort | null = null;
  private delivered = false;
  private stopped = false;
  private readonly cancelTimer: () => void;
  private windowStart = 0;
  private inWindow = 0;
  private readMs = 0;
  private loads = 0;
  private pendingTheme: { theme: ArtifactTheme; vars: CardUiVars } | null = null;

  constructor(private readonly options: CardFrameHostOptions) {
    options.window.addEventListener('message', this.onMessage);
    this.cancelTimer = scheduleTimeout(() => {
      if (!this.delivered) this.fail();
    }, options.timeoutMs ?? CARD_FRAME_TIMEOUT_MS);
  }

  /** The frame's window: the only source a handshake message is accepted from. */
  attach(target: Window | null): void {
    this.target = target;
  }

  /**
   * Tells the host the frame fired `load`. The shell's own load comes before it asks for its document and is not
   * counted; the card document's load is the first; any later one means the frame went somewhere else, and the card
   * is taken down.
   */
  notifyLoad(): void {
    if (this.stopped || !this.delivered) return;
    if (++this.loads >= 2) this.fail();
  }

  /**
   * Tells the host the frame fired `error`. Firefox fires `error` instead of a second `load` when the page policy
   * blocks a navigation (#436), so an error after delivery takes the card down too.
   */
  notifyError(): void {
    if (this.stopped || !this.delivered) return;
    this.fail();
  }

  /** Sends the room theme to the card. Kept until the card's port arrives if it has not yet. */
  setTheme(theme: ArtifactTheme, vars: CardUiVars): void {
    if (this.stopped) return;
    if (!this.port) {
      this.pendingTheme = { theme, vars };
      return;
    }
    try {
      this.port.postMessage({ type: 'theme', theme, vars });
    } catch {
      // The card is gone; nothing to restyle.
    }
  }

  destroy(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelTimer();
    this.options.window.removeEventListener('message', this.onMessage);
    if (this.port) {
      this.port.onmessage = null;
      try {
        this.port.close();
      } catch {
        // Already closed.
      }
      this.port = null;
    }
  }

  private fail(): void {
    if (this.stopped) return;
    this.destroy();
    this.options.onFailed(this.delivered);
  }

  private readonly onMessage = (event: MessageEvent): void => {
    if (this.stopped || !this.target || event.source !== this.target) return;
    // A sandbox without allow-same-origin always reports the origin 'null' (jsdom's made-up events report '').
    if (event.origin !== 'null' && event.origin !== '') return;
    const data: unknown = event.data;
    if (!data || typeof data !== 'object') return;
    const message = data as Record<string, unknown>;
    const port = event.ports[0] as MessagePort | undefined;
    if (!port) return;

    if (!this.delivered) {
      if (message['channel'] !== HTML_ARTIFACT_BRIDGE_CHANNEL || message['type'] !== 'host-ready') return;
      this.delivered = true;
      this.cancelTimer();
      try {
        port.postMessage({ type: 'render', srcdoc: this.options.srcdoc });
      } catch {
        this.fail();
      }
      return;
    }

    if (this.port) return;
    if (message['channel'] !== CARD_CHANNEL || message['type'] !== 'init') return;
    if (!sameNonce(message['nonce'], this.options.nonce)) return;
    this.port = port;
    // One port, taken once: the window listener has nothing left to hear.
    this.options.window.removeEventListener('message', this.onMessage);
    port.onmessage = this.onPortMessage;
    if (this.pendingTheme) {
      const { theme, vars } = this.pendingTheme;
      this.pendingTheme = null;
      this.setTheme(theme, vars);
    }
  };

  private readonly onPortMessage = (event: MessageEvent): void => {
    if (this.stopped) return;
    // Counted before anything is read from the message: a flood costs one comparison each until the port is closed.
    const now = Date.now();
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.inWindow = 0;
      this.readMs = 0;
    }
    if (++this.inWindow > CARD_PORT_MAX_MESSAGES_PER_SECOND) {
      this.fail();
      return;
    }
    // Reading the data is where a large message costs the page its time, so that is what is timed.
    const before = performance.now();
    const data: unknown = event.data;
    const kind = readPortMessage(data);
    this.readMs += performance.now() - before;
    // Only the card's own script holds the port, and it sends four shapes: ready, height, nav, history. Anything else
    // means the port was reached by the card's code; nav/history mean the card tried to navigate or push history (#436).
    if (kind === null || kind === 'nav' || kind === 'history' || this.readMs > CARD_PORT_MAX_READ_MS_PER_SECOND) {
      this.fail();
      return;
    }
    if (kind === 'ready') this.options.onReady();
    else this.options.onHeight(kind);
  };
}

/** `'ready'`, `'nav'`, `'history'`, a height in pixels, or null for anything else. */
function readPortMessage(data: unknown): 'ready' | 'nav' | 'history' | number | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const message = data as Record<string, unknown>;
  const type = message['type'];
  // Stops at the first key a card does not send, so a large message is not walked.
  let hasPx = false;
  for (const key in message) {
    if (key === 'px') hasPx = true;
    else if (key !== 'type') return null;
  }
  if (type === 'ready' || type === 'nav' || type === 'history') return hasPx ? null : type;
  const px = message['px'];
  return type === 'height' && typeof px === 'number' && Number.isFinite(px) ? px : null;
}

function sameNonce(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}
