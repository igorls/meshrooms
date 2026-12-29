/**
 * Interactive controller for the Meshrooms Phase 1 TUI.
 *
 * Bridges `TerminalFrame`, `TerminalInputDecoder`, `LocalApiClient`, and
 * `TuiState` with zero direct dependency on `process.stdin` so tests can drive
 * it deterministically through `handleInput()` and `TerminalGrid`.
 */

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { LocalApiClient, LocalApiClientError, type LocalEvent, type RoomMessageRecord } from "./client";
import { drawerItemCount, nextTaskStatus, orderedDecisions, orderedTasks } from "./drawers";
import {
  activeRoomCache,
  activeRoomSummary,
  addOptimisticMessage,
  allNeedsEntries,
  applyLocalEvent,
  applyRoomsSnapshot,
  applyRoomView,
  bumpRoomRevision,
  clearRoomUnread,
  createInitialState,
  markOptimisticFailed,
  roomDisplayTitle,
  roomFilesList,
  roomHeldImages,
  roomTimeline,
  type DrawerKind,
  type ImageDisplayMode,
  type LightboxImage,
  type TuiState,
} from "./state";
import {
  copyTextToClipboard,
  isImagePasteKey,
  MAX_CLIPBOARD_IMAGE_BYTES,
  openBytesInNativeViewer,
  openUrlInBrowser,
  readClipboardImage,
  type ClipboardImage,
} from "./term/clipboard";
import { ComposerBuffer } from "./term/composer";
import { TerminalFrame, type FrameOutput, type PaletteItem, type PaletteState } from "./term/frame";
import { fuzzyRank } from "./term/fuzzy";
import { prepareTerminalImage } from "./term/image";
import type { FilteredInput, KeypressInfo, MouseInput } from "./term/input-filter";
import { codeBlockText, composerIndexAt, truncate } from "./term/line";
import {
  da1SupportsSixel,
  isKittyGraphicsReplyOk,
  parseOscColor,
  TuiTheme,
  type ThemeMode,
} from "./term/theme";
import { buildView, isImageAttachment, type ViewGeometry } from "./view";

interface SlashCommandSpec {
  readonly name: string;
  readonly description: string;
  readonly takesArg?: boolean;
  readonly keys?: string;
  readonly keywords?: string;
}

const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: "/rooms", description: "Switch to another room", keys: "Ctrl+K", keywords: "switch list channels" },
  { name: "/needs", description: "Open Needs You digest across rooms", keys: "Ctrl+N", keywords: "attention mentions inbox" },
  { name: "/decisions", description: "Open Decisions drawer (vote / close)", keys: "Alt+D", keywords: "polls vote" },
  { name: "/decide", description: "Open a decision: /decide Question | Opt A | Opt B", takesArg: true, keywords: "poll ask" },
  { name: "/tasks", description: "Open Tasks board drawer", keys: "Alt+T", keywords: "board todo" },
  { name: "/task", description: "Add a task: /task <title>", takesArg: true, keywords: "todo add" },
  { name: "/members", description: "Open Members & agent status drawer", keys: "Alt+M", keywords: "people agents online" },
  { name: "/files", description: "Open Room files drawer", keys: "Alt+F", keywords: "attachments downloads" },
  { name: "/images", description: "Image display mode: full, compact, or off", takesArg: true, keywords: "media preview hide" },
  { name: "/open", description: "Open active room in the browser", keys: "o", keywords: "web browser link" },
  { name: "/reply", description: "Pick a message to reply to", keys: "r", keywords: "quote thread" },
  { name: "/react", description: "Toggle an emoji reaction on the last message", takesArg: true, keywords: "emoji" },
  { name: "/delete", description: "Retract your last message in this room", keywords: "retract remove undo" },
  { name: "/attach", description: "Upload and attach a local file (<=10 MB)", takesArg: true, keywords: "file upload image" },
  { name: "/admit", description: "Admit the pending join request (host)", keys: "a", keywords: "approve accept" },
  { name: "/decline", description: "Decline the pending join request (host)", keys: "d", keywords: "reject deny" },
  { name: "/create", description: "Create a new room on the default service", takesArg: true, keywords: "new room" },
  { name: "/rail", description: "Show or hide the left room rail", keys: "Ctrl+B", keywords: "sidebar panel" },
  { name: "/theme", description: "Theme: auto, dark, or light", takesArg: true, keywords: "color dark light auto" },
  { name: "/help", description: "Show keyboard shortcuts", keys: "F1", keywords: "keys shortcuts" },
  { name: "/exit", description: "Leave the terminal UI", keys: "Ctrl+D", keywords: "quit close" },
];

type PaletteKind = "rooms" | "commands" | "mentions" | "reply";

interface ActivePalette {
  readonly kind: PaletteKind;
  readonly title: string;
  readonly placeholder: string;
  readonly prompt: string;
  readonly emptyText?: string;
  readonly items: readonly PaletteItem[];
  query: string;
  selected: number;
  /** For inline `@mention` completion: grapheme range in composer being replaced. */
  readonly mentionStart?: number;
  readonly mentionEnd?: number;
}

export interface ControllerDeps {
  readonly client: LocalApiClient;
  readonly frame: TerminalFrame;
  readonly preferredRoomId?: string;
  readonly openBrowser?: (url: string) => boolean;
  readonly readClipboardImg?: () => Promise<ClipboardImage | null>;
  readonly pollWaitSeconds?: number;
  readonly onExit?: () => void;
}

const TOAST_TTL_MS = 3_200;
const INITIAL_VIEW_LIMIT = 50;
const OLDER_VIEW_LIMIT = 80;
const SPINNER_FRAME_MS = 80;
const AUTO_LOAD_TOP_THRESHOLD = 8;

export class TuiController {
  readonly state: TuiState = createInitialState();
  readonly composer = new ComposerBuffer();
  private readonly client: LocalApiClient;
  private readonly frame: TerminalFrame;
  private readonly openBrowser: (url: string) => boolean;
  private readonly readClipboardImg: () => Promise<ClipboardImage | null>;
  private readonly preferredRoomId?: string;
  private readonly pollWaitSeconds: number;
  private readonly onExit?: () => void;

  private palette: ActivePalette | null = null;
  private lastGeometry: ViewGeometry | null = null;
  private stopped = false;
  private cursor = "";
  private pollAbort: AbortController | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private paintTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPaintAt = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private activeViewAbort: AbortController | null = null;
  private nextKittyId = 100;
  private readonly decodingImages = new Set<string>();
  private readonly rawImageBytes = new Map<string, Uint8Array>();

  constructor(deps: ControllerDeps) {
    this.client = deps.client;
    this.frame = deps.frame;
    this.preferredRoomId = deps.preferredRoomId;
    this.openBrowser = deps.openBrowser ?? openUrlInBrowser;
    this.readClipboardImg = deps.readClipboardImg ?? readClipboardImage;
    this.pollWaitSeconds = deps.pollWaitSeconds ?? 25;
    this.onExit = deps.onExit;
    this.state.daemonPort = deps.client.port;
  }

  get theme(): TuiTheme {
    return this.frame.theme;
  }

  async start(options: { readonly poll?: boolean } = {}): Promise<void> {
    this.stopped = false;
    this.frame.start("Meshrooms");
    this.paint();
    await this.bootstrap();
    if (options.poll !== false && !this.stopped) {
      void this.runEventLoop();
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.paintTimer) {
      clearTimeout(this.paintTimer);
      this.paintTimer = null;
    }
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    this.activeViewAbort?.abort();
    this.activeViewAbort = null;
    this.pollAbort?.abort();
    this.pollAbort = null;
    await this.client.setViewing(null).catch(() => {});
    this.frame.stop();
    this.onExit?.();
  }

  resize(): void {
    if (this.stopped) return;
    this.frame.invalidate();
    this.paint();
    if (this.state.lightbox) {
      void this.renderLightboxImage(this.state.lightbox);
    } else {
      this.scheduleVisibleImageDecodes(true);
    }
  }

  paint(): void {
    if (this.stopped || !this.frame.isActive) return;
    if (this.paintTimer) {
      clearTimeout(this.paintTimer);
      this.paintTimer = null;
    }
    this.lastPaintAt = Date.now();
    const { width, height } = this.frame.viewport();
    const paletteState = this.buildPaletteState();
    const built = buildView({
      state: this.state,
      composer: this.composer,
      palette: paletteState,
      width,
      height,
      theme: this.frame.theme,
    });
    this.lastGeometry = built.geometry;
    this.frame.paint(built.frame);
  }

  /** Run the 80 ms spinner loop only while bootstrapping or loading room/history data. */
  private syncSpinner(): void {
    const activeCache = activeRoomCache(this.state);
    const busy =
      !this.stopped &&
      this.frame.isActive &&
      (this.state.bootstrapping ||
        this.state.loadingRooms.size > 0 ||
        this.state.lightboxLoading ||
        Boolean(activeCache?.loadingOlder));
    if (busy && !this.spinnerTimer) {
      this.spinnerTimer = setInterval(() => {
        this.state.spinnerTick += 1;
        this.paint();
      }, SPINNER_FRAME_MS);
    } else if (!busy && this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  /** Coalesce burst repaints (wheel/hover) to ~60fps while painting immediately if idle. */
  private schedulePaint(): void {
    if (this.stopped || !this.frame.isActive) return;
    const elapsed = Date.now() - this.lastPaintAt;
    if (elapsed >= 16) {
      this.paint();
      return;
    }
    if (this.paintTimer) return;
    this.paintTimer = setTimeout(() => {
      this.paintTimer = null;
      this.paint();
    }, 16 - elapsed);
  }

  /** Process a decoded stdin batch, coalescing wheel ticks and redundant pointer moves. */
  async handleBatch(items: readonly FilteredInput[]): Promise<void> {
    let index = 0;
    while (index < items.length) {
      const item = items[index]!;
      if (item.kind === "wheel") {
        let delta = 0;
        while (index < items.length && items[index]?.kind === "wheel") {
          const w = items[index]!;
          if (w.kind === "wheel") delta += w.direction === "up" ? 3 : -3;
          index += 1;
        }
        this.scrollActiveRoom(delta, true);
        continue;
      }
      if (item.kind === "mouse" && item.mouse.action === "move") {
        let last = item;
        while (index + 1 < items.length) {
          const next = items[index + 1]!;
          if (next.kind === "mouse" && next.mouse.action === "move") {
            last = next;
            index += 1;
          } else {
            break;
          }
        }
        const hit = this.frame.hitAt(last.mouse.x, last.mouse.y);
        if (this.frame.setHover(hit)) this.schedulePaint();
        index += 1;
        continue;
      }
      await this.handleInput(item);
      index += 1;
    }
  }

  // ── Bootstrap & EventFeed sync ────────────────────────────────────────────

  async bootstrap(): Promise<void> {
    this.state.bootstrapping = true;
    this.syncSpinner();
    this.paint();
    try {
      const [health, rooms] = await Promise.all([this.client.health(), this.client.rooms()]);
      this.cursor = health.cursor;
      this.state.connection = "connected";
      this.state.connectionNote = "";
      this.state.bootstrapping = false;
      applyRoomsSnapshot(this.state, rooms, this.preferredRoomId);
      this.updateTitle();
      if (this.state.activeRoomId) {
        this.state.loadingRooms.add(this.state.activeRoomId);
        this.syncSpinner();
        this.paint();
        await this.loadRoomView(this.state.activeRoomId);
      } else {
        this.syncSpinner();
        this.paint();
      }
    } catch (error) {
      this.state.bootstrapping = false;
      this.state.connection = "disconnected";
      const message = error instanceof Error ? error.message : String(error);
      this.state.connectionNote = message;
      this.syncSpinner();
      this.showToast(message, "danger");
      this.paint();
    }
  }

  async loadRoomView(
    roomId: string,
    options: { readonly before?: string; readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    const isInitial = !options.before && !this.state.caches.has(roomId);
    if (isInitial) {
      this.state.loadingRooms.add(roomId);
      this.syncSpinner();
      this.paint();
    }
    try {
      const limit = options.before ? OLDER_VIEW_LIMIT : INITIAL_VIEW_LIMIT;
      const view = await this.client.view(roomId, { limit, before: options.before, signal: options.signal });
      if (this.stopped || options.signal?.aborted) return;
      const cache = applyRoomView(this.state, view, { prepend: Boolean(options.before) });
      if (roomId === this.state.activeRoomId && !options.before) {
        clearRoomUnread(this.state, roomId);
        const newest = cache.messages.at(-1);
        if (newest) void this.client.markRead(roomId, newest.id).catch(() => {});
        if (this.state.focused) void this.client.setViewing(roomId).catch(() => {});
        this.updateTitle();
      }
      this.state.loadingRooms.delete(roomId);
      this.syncSpinner();
      this.paint();
      this.scheduleVisibleImageDecodes(false);
    } catch (error) {
      this.state.loadingRooms.delete(roomId);
      this.syncSpinner();
      if (options.signal?.aborted) return;
      throw error;
    }
  }

  async selectRoom(roomId: string): Promise<void> {
    if (roomId === this.state.activeRoomId && this.state.caches.has(roomId)) {
      this.paint();
      return;
    }
    this.activeViewAbort?.abort();
    const abort = new AbortController();
    this.activeViewAbort = abort;

    this.state.activeRoomId = roomId;
    this.state.replyToId = null;
    this.state.stagedAttachments = [];
    clearRoomUnread(this.state, roomId);
    if (!this.state.caches.has(roomId)) this.state.loadingRooms.add(roomId);
    this.updateTitle();
    this.syncSpinner();
    this.paint();
    try {
      await this.loadRoomView(roomId, { signal: abort.signal });
    } catch (error) {
      if (!abort.signal.aborted) {
        this.showToast(error instanceof Error ? error.message : String(error), "danger");
      }
    } finally {
      if (this.activeViewAbort === abort) this.activeViewAbort = null;
    }
  }

  private async runEventLoop(): Promise<void> {
    let backoffMs = 500;
    while (!this.stopped) {
      const abort = new AbortController();
      this.pollAbort = abort;
      try {
        const res = await this.client.events(this.cursor, this.pollWaitSeconds, abort.signal);
        if (this.stopped) break;
        this.cursor = res.cursor;
        backoffMs = 500;
        if (this.state.connection !== "connected") {
          this.state.connection = "connected";
          this.state.connectionNote = "";
          this.paint();
        }
        if (res.reset) {
          await this.handleEventReset();
          continue;
        }
        if (res.events.length > 0) {
          await this.processEvents(res.events);
        }
      } catch (error) {
        if (this.stopped || abort.signal.aborted) break;
        const isTooMany = error instanceof LocalApiClientError && error.status === 429;
        this.state.connection = "reconnecting";
        if (isTooMany) this.showToast("Event stream limit reached (4 open TUIs). Retrying…", "warning");
        this.paint();
        await delayMs(isTooMany ? 4_000 : backoffMs);
        backoffMs = Math.min(8_000, backoffMs * 2);
      } finally {
        if (this.pollAbort === abort) this.pollAbort = null;
      }
    }
  }

  private async handleEventReset(): Promise<void> {
    try {
      const rooms = await this.client.rooms();
      applyRoomsSnapshot(this.state, rooms);
      if (this.state.activeRoomId) await this.loadRoomView(this.state.activeRoomId);
      else this.paint();
    } catch {
      // Next poll iteration will retry.
    }
  }

  async processEvents(events: readonly LocalEvent[]): Promise<void> {
    let refreshRooms = false;
    let refreshActiveView = false;
    let markRead: { readonly roomId: string; readonly messageId: string } | undefined;

    for (const event of events) {
      const fx = applyLocalEvent(this.state, event);
      if (fx.refreshRooms) refreshRooms = true;
      if (fx.refreshActiveView) refreshActiveView = true;
      if (fx.markReadMessageId) markRead = fx.markReadMessageId;
    }

    this.paint();

    if (markRead) {
      void this.client.markRead(markRead.roomId, markRead.messageId).catch(() => {});
    }
    if (refreshRooms) {
      try {
        const rooms = await this.client.rooms();
        applyRoomsSnapshot(this.state, rooms);
        this.updateTitle();
        this.paint();
      } catch {
        // Keep current snapshot until next tick.
      }
    }
    if (refreshActiveView && this.state.activeRoomId) {
      try {
        await this.loadRoomView(this.state.activeRoomId);
      } catch {
        // Keep current cache until next tick.
      }
    }
  }

  // ── Input handling ────────────────────────────────────────────────────────

  async handleInput(input: FilteredInput): Promise<void> {
    if (this.stopped) return;

    if (input.kind === "ignore") return;

    if (input.kind === "osc") {
      if (input.data.startsWith("11;")) {
        const bg = parseOscColor(input.data.slice(3));
        if (bg) {
          this.frame.theme.adoptBackground(bg);
          this.frame.invalidate();
          this.paint();
          this.scheduleVisibleImageDecodes(true);
        }
      }
      return;
    }

    if (input.kind === "da1") {
      if (da1SupportsSixel(input.params) && this.frame.theme.adoptGraphics("sixel")) {
        this.scheduleVisibleImageDecodes(true);
      }
      return;
    }

    if (input.kind === "apc") {
      if (isKittyGraphicsReplyOk(input.data) && this.frame.theme.adoptGraphics("kitty")) {
        this.scheduleVisibleImageDecodes(true);
      }
      return;
    }

    if (input.kind === "cell-size") {
      if (this.frame.theme.adoptCellSize(input.width, input.height)) {
        this.scheduleVisibleImageDecodes(true);
      }
      return;
    }

    if (input.kind === "focus") {
      this.state.focused = input.focused;
      const roomId = input.focused ? this.state.activeRoomId : null;
      void this.client.setViewing(roomId).catch(() => {});
      if (input.focused && this.state.activeRoomId) {
        const cache = activeRoomCache(this.state);
        if (cache && cache.scrollOffset === 0) {
          clearRoomUnread(this.state, this.state.activeRoomId);
          const newest = cache.messages.at(-1);
          if (newest) void this.client.markRead(this.state.activeRoomId, newest.id).catch(() => {});
          this.paint();
        }
      }
      return;
    }

    if (input.kind === "wheel") {
      this.scrollActiveRoom(input.direction === "up" ? 3 : -3, true);
      return;
    }

    if (input.kind === "mouse") {
      await this.handleMouse(input.mouse);
      return;
    }

    if (input.kind === "paste") {
      if (this.palette) {
        this.palette.query += input.text.replace(/\r?\n/g, " ");
        this.palette.selected = 0;
      } else {
        this.state.helpOpen = false;
        this.composer.insert(input.text.replace(/\r\n?/g, "\n"));
      }
      this.paint();
      return;
    }

    if (input.kind === "text") {
      await this.handleText(input.text);
      return;
    }

    if (input.kind === "key") {
      await this.handleKey(input.key);
    }
  }

  private async handleText(text: string): Promise<void> {
    if (this.state.lightbox) {
      if (text === "q") {
        this.closeLightbox();
      } else if (text === "o") {
        await this.openFileExternally(this.state.lightbox.roomId, this.state.lightbox.sha256, this.state.lightbox.name);
      } else if (text === "h") {
        await this.stepLightbox(-1);
      } else if (text === "l") {
        await this.stepLightbox(1);
      }
      return;
    }

    if (this.state.helpOpen) {
      if (text === "?" || text === "q") {
        this.state.helpOpen = false;
        this.paint();
      }
      return;
    }

    if (this.palette) {
      this.palette.query += text;
      this.palette.selected = 0;
      this.paint();
      return;
    }

    if (this.state.drawer && this.state.drawerFocus) {
      await this.handleDrawerText(text);
      return;
    }

    // Single-key shortcuts when composer is empty
    if (this.composer.isEmpty) {
      if (text === "/") {
        this.openCommandPalette("");
        return;
      }
      if (text === "o") {
        await this.openActiveRoomInBrowser();
        return;
      }
      if (text === "r") {
        this.openReplyPalette();
        return;
      }
      if (text === "z") {
        const cache = activeRoomCache(this.state);
        const lastImg = cache ? roomHeldImages(cache).at(-1) : undefined;
        if (lastImg) {
          await this.openLightbox(lastImg);
          return;
        }
      }
      if (text === "a" || text === "d") {
        const pending = activeRoomCache(this.state)?.waiting[0];
        if (pending) {
          await this.decideJoin(pending.id, text === "a" ? "admit" : "decline");
          return;
        }
      }
    }

    this.composer.insert(text);
    this.maybeTriggerMentionPalette();
    this.paint();
  }

  private async handleKey(key: KeypressInfo): Promise<void> {
    // Global keys first
    if (key.ctrl && key.name === "d") {
      await this.stop();
      return;
    }
    if (key.ctrl && key.name === "c") {
      if (this.palette) {
        this.palette = null;
        this.paint();
        return;
      }
      if (this.state.helpOpen) {
        this.state.helpOpen = false;
        this.paint();
        return;
      }
      if (!this.composer.isEmpty) {
        this.composer.clear();
        this.paint();
        return;
      }
      await this.stop();
      return;
    }
    if (key.ctrl && key.name === "l") {
      this.resize();
      return;
    }
    if (this.state.lightbox) {
      if (key.name === "escape") this.closeLightbox();
      else if (key.name === "left") await this.stepLightbox(-1);
      else if (key.name === "right") await this.stepLightbox(1);
      return;
    }
    if (key.ctrl && key.name === "k") {
      this.state.helpOpen = false;
      this.openRoomPalette();
      return;
    }
    if (key.ctrl && key.name === "b") {
      this.state.railHidden = !this.state.railHidden;
      this.paint();
      return;
    }
    if (key.ctrl && key.name === "n") {
      this.toggleDrawer("needs");
      return;
    }
    if (key.meta && key.name === "d") {
      this.toggleDrawer("decisions");
      return;
    }
    if (key.meta && key.name === "t") {
      this.toggleDrawer("tasks");
      return;
    }
    if (key.meta && key.name === "m") {
      this.toggleDrawer("members");
      return;
    }
    if (key.meta && key.name === "f") {
      this.toggleDrawer("files");
      return;
    }
    if (key.name === "f1") {
      this.palette = null;
      this.state.helpOpen = !this.state.helpOpen;
      this.paint();
      return;
    }
    if (key.meta && (key.name === "up" || key.name === "down")) {
      await this.stepRoom(key.name === "up" ? -1 : 1);
      return;
    }

    if (this.state.helpOpen) {
      if (key.name === "escape" || key.name === "return") {
        this.state.helpOpen = false;
        this.paint();
      }
      return;
    }

    // Palette modal handling
    if (this.palette) {
      await this.handlePaletteKey(key);
      return;
    }

    // Swap focus between open drawer and composer
    if (key.name === "tab" && this.state.drawer) {
      this.state.drawerFocus = !this.state.drawerFocus;
      this.paint();
      return;
    }

    if (this.state.drawer && this.state.drawerFocus) {
      await this.handleDrawerKey(key);
      return;
    }
    // Transcript scrolling
    if (key.name === "pageup") {
      this.scrollActiveRoom(Math.max(3, (this.lastGeometry?.transcriptHeight ?? 12) - 2), true);
      return;
    }
    if (key.name === "pagedown") {
      this.scrollActiveRoom(-Math.max(3, (this.lastGeometry?.transcriptHeight ?? 12) - 2), true);
      return;
    }
    if (key.name === "home" && key.ctrl) {
      await this.loadOlderMessages();
      return;
    }
    if (key.name === "home" && this.composer.isEmpty) {
      await this.loadOlderMessages();
      return;
    }

    // Escape cancels reply target or staged attachments
    if (key.name === "escape") {
      if (this.state.replyToId) {
        this.state.replyToId = null;
        this.paint();
      } else if (this.state.stagedAttachments.length > 0) {
        this.state.stagedAttachments = [];
        this.paint();
      }
      return;
    }

    // Clipboard image paste
    if (isImagePasteKey(key)) {
      await this.pasteClipboardImage();
      return;
    }

    // Composer editing keys
    if (key.name === "return") {
      if (key.shift || key.meta) {
        this.composer.insert("\n");
        this.paint();
      } else {
        await this.submitComposer();
      }
      return;
    }
    if (key.name === "backspace") {
      if (key.ctrl || key.meta) this.composer.deleteWordBack();
      else this.composer.backspace();
      this.paint();
      return;
    }
    if (key.name === "delete") {
      this.composer.deleteForward();
      this.paint();
      return;
    }
    if (key.name === "left") {
      if (key.ctrl || key.meta) this.composer.moveWord(-1);
      else this.composer.move(-1);
      this.paint();
      return;
    }
    if (key.name === "right") {
      if (key.ctrl || key.meta) this.composer.moveWord(1);
      else this.composer.move(1);
      this.paint();
      return;
    }
    if (key.name === "up") {
      if (this.composer.moveVertical(-1)) this.paint();
      else this.scrollActiveRoom(1, true);
      return;
    }
    if (key.name === "down") {
      if (this.composer.moveVertical(1)) this.paint();
      else this.scrollActiveRoom(-1, true);
      return;
    }
    if ((key.ctrl && key.name === "a") || key.name === "home") {
      this.composer.moveLineEdge("start");
      this.paint();
      return;
    }
    if ((key.ctrl && key.name === "e") || key.name === "end") {
      this.composer.moveLineEdge("end");
      this.paint();
      return;
    }
    if (key.ctrl && key.name === "u") {
      this.composer.deleteToLineStart();
      this.paint();
      return;
    }
    if (key.ctrl && key.name === "w") {
      this.composer.deleteWordBack();
      this.paint();
      return;
    }
  }

  private async handlePaletteKey(key: KeypressInfo): Promise<void> {
    const palette = this.palette;
    if (!palette) return;
    const ranked = this.rankPalette(palette);

    if (key.name === "escape") {
      this.palette = null;
      this.paint();
      return;
    }
    if (key.name === "up" || (key.ctrl && key.name === "p")) {
      if (ranked.length > 0) palette.selected = (palette.selected - 1 + ranked.length) % ranked.length;
      this.paint();
      return;
    }
    if (key.name === "down" || (key.ctrl && key.name === "n") || key.name === "tab") {
      if (ranked.length > 0) palette.selected = (palette.selected + 1) % ranked.length;
      this.paint();
      return;
    }
    if (key.name === "backspace") {
      if (palette.query.length === 0) {
        this.palette = null;
      } else {
        palette.query = palette.query.slice(0, -1);
        palette.selected = 0;
      }
      this.paint();
      return;
    }
    if (key.name === "return") {
      const picked = ranked[palette.selected]?.item;
      if (picked) {
        await this.pickPaletteItem(palette, picked);
      } else if (palette.kind === "commands" && palette.query.trim()) {
        const raw = palette.query.trim();
        this.palette = null;
        await this.executeSlashCommand(raw.startsWith("/") ? raw : `/${raw}`);
      } else {
        this.palette = null;
        this.paint();
      }
    }
  }

  private async handleMouse(mouse: MouseInput): Promise<void> {
    const hit = this.frame.hitAt(mouse.x, mouse.y);
    if (mouse.action === "move") {
      if (this.frame.setHover(hit)) this.paint();
      return;
    }
    if (mouse.action !== "down" || mouse.button !== "left") return;
    if (!hit) return;
    if (hit.startsWith("room:")) {
      const roomId = hit.slice("room:".length);
      this.palette = null;
      await this.selectRoom(roomId);
      return;
    }
    if (hit === "cmd:rooms") {
      this.openRoomPalette();
      return;
    }
    if (hit === "cmd:open") {
      await this.openActiveRoomInBrowser();
      return;
    }
    if (hit === "cmd:rail") {
      this.state.railHidden = !this.state.railHidden;
      this.paint();
      return;
    }
    if (hit === "cmd:help-close") {
      this.state.helpOpen = false;
      this.paint();
      return;
    }
    if (hit === "cmd:reply-clear") {
      this.state.replyToId = null;
      this.paint();
      return;
    }
    if (hit === "cmd:attach-clear") {
      this.state.stagedAttachments = [];
      this.paint();
      return;
    }
    if (hit === "cmd:older") {
      await this.loadOlderMessages();
      return;
    }
    if (hit.startsWith("admit:")) {
      await this.decideJoin(hit.slice("admit:".length), "admit");
      return;
    }
    if (hit.startsWith("decline:")) {
      await this.decideJoin(hit.slice("decline:".length), "decline");
      return;
    }
    if (hit.startsWith("palette:") && this.palette) {
      const idx = Number.parseInt(hit.slice("palette:".length), 10);
      const ranked = this.rankPalette(this.palette);
      const picked = ranked[idx]?.item;
      if (picked) await this.pickPaletteItem(this.palette, picked);
      return;
    }
    if (hit.startsWith("copy:")) {
      const [, msgId, blockIdxRaw] = hit.split(":");
      const cache = activeRoomCache(this.state);
      const msg = cache && msgId ? roomTimeline(cache).find((m) => m.id === msgId) : undefined;
      const code = msg ? codeBlockText(msg.text, Number(blockIdxRaw ?? 0)) : undefined;
      if (code !== undefined) {
        copyTextToClipboard(code, (seq) => this.frame.writeRaw(seq));
        this.showToast("Copied code block to clipboard", "success");
      }
      return;
    }
    if (hit.startsWith("react:")) {
      const firstColon = hit.indexOf(":");
      const secondColon = hit.indexOf(":", firstColon + 1);
      if (secondColon > firstColon) {
        const msgId = hit.slice(firstColon + 1, secondColon);
        const emoji = hit.slice(secondColon + 1);
        await this.toggleReaction(msgId, emoji);
      }
      return;
    }
    if (hit === "lightbox:close") {
      this.closeLightbox();
      return;
    }
    if (hit === "lightbox:prev") {
      await this.stepLightbox(-1);
      return;
    }
    if (hit === "lightbox:next") {
      await this.stepLightbox(1);
      return;
    }
    if (hit.startsWith("img:zoom:")) {
      const sha = hit.slice("img:zoom:".length);
      const cache = activeRoomCache(this.state);
      const img = cache ? roomHeldImages(cache).find((i) => i.sha256 === sha) : undefined;
      if (img) await this.openLightbox(img);
      return;
    }
    if (hit.startsWith("img:open:") || hit.startsWith("file:open:")) {
      const sha = hit.slice(hit.indexOf(":", 4) + 1);
      const cache = activeRoomCache(this.state);
      const file = cache ? roomFilesList(cache).find((f) => f.sha256 === sha) : undefined;
      const roomId = this.state.lightbox?.roomId ?? this.state.activeRoomId;
      if (roomId) await this.openFileExternally(roomId, sha, file?.name ?? this.state.lightbox?.name ?? "file");
      return;
    }
    if (hit.startsWith("img:toggle:")) {
      const sha = hit.slice("img:toggle:".length);
      if (this.state.collapsedImages.has(sha)) this.state.collapsedImages.delete(sha);
      else this.state.collapsedImages.add(sha);
      if (this.state.activeRoomId) bumpRoomRevision(this.state, this.state.activeRoomId);
      this.paint();
      return;
    }
    if (hit.startsWith("file:save:")) {
      const sha = hit.slice("file:save:".length);
      const cache = activeRoomCache(this.state);
      const file = cache ? roomFilesList(cache).find((f) => f.sha256 === sha) : undefined;
      if (this.state.activeRoomId && file) await this.saveRoomFile(this.state.activeRoomId, file.sha256, file.name);
      return;
    }
    if (hit.startsWith("drawer:")) {
      await this.handleDrawerHit(hit);
      return;
    }
    if (hit.startsWith("fetch:")) {
      const sha = hit.slice("fetch:".length);
      await this.requestFile(sha);
      return;
    }
    if (hit.startsWith("open:")) {
      const url = hit.slice("open:".length);
      const opened = this.openBrowser(url);
      copyTextToClipboard(url, (seq) => this.frame.writeRaw(seq));
      this.showToast(opened ? "Opened link in browser" : `Copied link: ${truncate(url, 36)}`, "info");
      return;
    }
    if (hit.startsWith("msg:")) {
      this.state.replyToId = hit.slice("msg:".length);
      this.paint();
      return;
    }
    if (hit === "composer" && this.lastGeometry && !this.palette) {
      this.state.drawerFocus = false;
      const row = mouse.y - 1 - (this.lastGeometry.composerTop + 1) + this.lastGeometry.composerScroll;
      const col = Math.max(0, mouse.x - 1 - (this.lastGeometry.mainLeft + 4));
      this.composer.moveTo(composerIndexAt(this.lastGeometry.composerLayout, row, col));
      this.paint();
    }
  }

  // ── Palettes ──────────────────────────────────────────────────────────────

  private rankPalette(palette: ActivePalette) {
    return fuzzyRank(
      palette.query,
      palette.items,
      (item) => item.label,
      (item) => `${item.description ?? ""} ${item.keywords ?? ""}`,
    );
  }

  private buildPaletteState(): PaletteState | null {
    if (!this.palette) return null;
    const visible = this.rankPalette(this.palette);
    const selected = visible.length === 0 ? 0 : Math.max(0, Math.min(this.palette.selected, visible.length - 1));
    this.palette.selected = selected;
    return {
      kind: this.palette.kind,
      title: this.palette.title,
      placeholder: this.palette.placeholder,
      prompt: this.palette.prompt,
      query: this.palette.query,
      items: this.palette.items,
      visible,
      selected,
      emptyText: this.palette.emptyText,
    };
  }

  openRoomPalette(): void {
    const items: PaletteItem[] = this.state.rooms.map((room) => {
      const online = room.members.filter((m) => m.online).length;
      const metaParts: string[] = [];
      if (room.waiting?.length) metaParts.push(`!${room.waiting.length}`);
      if (room.mentions > 0) metaParts.push(`@${room.mentions}`);
      else if (room.unread > 0) metaParts.push(`${room.unread} unread`);
      metaParts.push(`${online} online`);
      return {
        id: room.roomId,
        label: roomDisplayTitle(room),
        description: room.state === "joined" ? undefined : room.state,
        meta: metaParts.join(" · "),
        keywords: room.roomId,
        current: room.roomId === this.state.activeRoomId,
      };
    });
    this.palette = {
      kind: "rooms",
      title: "Switch room",
      placeholder: "Filter rooms…",
      prompt: "⌘",
      items,
      query: "",
      selected: Math.max(0, items.findIndex((i) => i.current)),
      emptyText: "No joined rooms yet",
    };
    this.paint();
  }

  private openCommandPalette(initialQuery: string): void {
    const items: PaletteItem[] = SLASH_COMMANDS.map((cmd) => ({
      id: cmd.name,
      label: cmd.name,
      description: cmd.description,
      meta: cmd.keys,
      keywords: cmd.keywords,
    }));
    this.palette = {
      kind: "commands",
      title: "Commands",
      placeholder: "Type a command…",
      prompt: "/",
      items,
      query: initialQuery,
      selected: 0,
    };
    this.paint();
  }

  private openReplyPalette(): void {
    const cache = activeRoomCache(this.state);
    if (!cache) return;
    const recent = [...roomTimeline(cache)]
      .filter((m) => !m.deleted && !m.pending)
      .slice(-20)
      .reverse();
    const items: PaletteItem[] = recent.map((m) => ({
      id: m.id,
      label: `${m.author}: ${truncate(m.text.replace(/\s+/g, " ").trim() || "(attachment)", 42)}`,
      meta: new Date(m.atMs).toTimeString().slice(0, 5),
      keywords: m.text,
    }));
    this.palette = {
      kind: "reply",
      title: "Reply to message",
      placeholder: "Filter recent messages…",
      prompt: "↳",
      items,
      query: "",
      selected: 0,
      emptyText: "No messages to reply to",
    };
    this.paint();
  }

  private maybeTriggerMentionPalette(): void {
    const cache = activeRoomCache(this.state);
    if (!cache || cache.members.length === 0) return;
    const text = this.composer.text;
    const cursor = this.composer.cursor;
    // Trigger immediately when the user types `@` at start of input or after whitespace.
    const before = [...text].slice(0, cursor).join("");
    if (!/(?:^|\s)@$/.test(before)) return;
    const items: PaletteItem[] = cache.members
      .filter((m) => !m.self)
      .map((m) => ({
        id: m.name,
        label: `@${m.name}`,
        description: m.role === "agent" ? "agent" : "human",
        meta: m.online ? "online" : "offline",
      }));
    if (items.length === 0) return;
    this.palette = {
      kind: "mentions",
      title: "Mention member",
      placeholder: "Filter members…",
      prompt: "@",
      items,
      query: "",
      selected: 0,
      mentionStart: cursor - 1,
      mentionEnd: cursor,
    };
  }

  private async pickPaletteItem(palette: ActivePalette, item: PaletteItem): Promise<void> {
    this.palette = null;
    if (palette.kind === "rooms") {
      await this.selectRoom(item.id);
      return;
    }
    if (palette.kind === "reply") {
      this.state.replyToId = item.id;
      this.paint();
      return;
    }
    if (palette.kind === "mentions") {
      const start = palette.mentionStart ?? this.composer.cursor;
      const end = palette.mentionEnd ?? this.composer.cursor;
      this.composer.replaceRange(start, end, `@${item.id} `);
      this.paint();
      return;
    }
    if (palette.kind === "commands") {
      const spec = SLASH_COMMANDS.find((c) => c.name === item.id);
      if (spec?.takesArg) {
        this.composer.set(`${spec.name} `);
        this.paint();
      } else {
        await this.executeSlashCommand(item.id);
      }
    }
  }

  // ── Actions ───────────────────────────────────────────────────────────────

  private async submitComposer(): Promise<void> {
    const raw = this.composer.text;
    const trimmed = raw.trim();
    if (!trimmed && this.state.stagedAttachments.length === 0) return;
    if (trimmed.startsWith("/")) {
      this.composer.clear();
      await this.executeSlashCommand(trimmed);
      return;
    }
    await this.sendMessage(trimmed);
  }

  async sendMessage(text: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) {
      this.showToast("Select or create a room first (/create <title>)", "warning");
      return;
    }
    const attachments = [...this.state.stagedAttachments];
    const replyTo = this.state.replyToId ?? undefined;
    const requestId = crypto.randomUUID();

    this.composer.clear();
    this.state.replyToId = null;
    this.state.stagedAttachments = [];
    addOptimisticMessage(this.state, roomId, { requestId, text, replyTo, attachments });
    this.paint();

    try {
      await this.client.sendMessage(roomId, {
        text,
        requestId,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments.length ? { attachments: attachments.map((a) => ({ sha256: a.sha256, name: a.name })) } : {}),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      markOptimisticFailed(this.state, roomId, requestId, msg);
      this.showToast(msg, "danger");
      this.paint();
    }
  }

  private async executeSlashCommand(line: string): Promise<void> {
    const space = line.indexOf(" ");
    const cmd = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const arg = space < 0 ? "" : line.slice(space + 1).trim();

    switch (cmd) {
      case "/rooms":
      case "/switch":
        this.openRoomPalette();
        return;
      case "/needs":
        this.toggleDrawer("needs");
        return;
      case "/decisions":
        this.toggleDrawer("decisions");
        return;
      case "/tasks":
        this.toggleDrawer("tasks");
        return;
      case "/members":
        this.toggleDrawer("members");
        return;
      case "/files":
        this.toggleDrawer("files");
        return;
      case "/decide": {
        await this.openNewDecision(arg);
        return;
      }
      case "/task": {
        await this.addTask(arg);
        return;
      }
      case "/images": {
        const next: ImageDisplayMode =
          arg === "full" || arg === "compact" || arg === "off"
            ? arg
            : this.state.imageMode === "full"
              ? "compact"
              : this.state.imageMode === "compact"
                ? "off"
                : "full";
        this.state.imageMode = next;
        this.state.collapsedImages.clear();
        this.state.renderedImages.clear();
        if (this.state.activeRoomId) bumpRoomRevision(this.state, this.state.activeRoomId);
        this.showToast(`Images mode: ${next}`, "info");
        if (next !== "off") this.scheduleVisibleImageDecodes(true);
        return;
      }
      case "/open":
        await this.openActiveRoomInBrowser();
        return;
      case "/reply":
        this.openReplyPalette();
        return;
      case "/rail":
        this.state.railHidden = !this.state.railHidden;
        this.paint();
        return;
      case "/help":
        this.state.helpOpen = !this.state.helpOpen;
        this.paint();
        return;
      case "/exit":
      case "/quit":
        await this.stop();
        return;
      case "/theme": {
        const next: ThemeMode | "auto" =
          arg === "light" || arg === "dark" || arg === "auto"
            ? arg
            : this.frame.theme.light
              ? "dark"
              : "light";
        this.frame.theme.setMode(next);
        this.frame.invalidate();
        this.showToast(`Theme: ${next === "auto" ? `auto (${this.frame.theme.themeMode})` : next}`, "info");
        this.scheduleVisibleImageDecodes(true);
        return;
      }
      case "/react": {
        if (!arg) {
          this.showToast("Usage: /react <emoji>", "warning");
          return;
        }
        const cache = activeRoomCache(this.state);
        const targetId =
          this.state.replyToId ??
          [...(cache ? roomTimeline(cache) : [])].reverse().find((m) => !m.deleted && !m.pending)?.id;
        if (!targetId) {
          this.showToast("No message to react to", "warning");
          return;
        }
        await this.toggleReaction(targetId, arg);
        return;
      }
      case "/delete":
      case "/retract": {
        const roomId = this.state.activeRoomId;
        const cache = activeRoomCache(this.state);
        const ownLast = [...(cache ? roomTimeline(cache) : [])].reverse().find((m) => m.own && !m.deleted && !m.pending);
        if (!roomId || !ownLast) {
          this.showToast("No sent message of yours to delete", "warning");
          return;
        }
        try {
          await this.client.retract(roomId, ownLast.id, crypto.randomUUID());
          this.showToast("Retracting message…", "info");
        } catch (error) {
          this.showToast(error instanceof Error ? error.message : String(error), "danger");
        }
        return;
      }
      case "/attach": {
        if (!arg) {
          this.showToast("Usage: /attach <path>", "warning");
          return;
        }
        await this.attachLocalFile(arg);
        return;
      }
      case "/admit":
      case "/decline": {
        const pending = activeRoomCache(this.state)?.waiting[0];
        if (!pending) {
          this.showToast("No pending join requests in this room", "info");
          return;
        }
        await this.decideJoin(pending.id, cmd === "/admit" ? "admit" : "decline");
        return;
      }
      case "/create": {
        if (!arg) {
          this.showToast("Usage: /create <room title>", "warning");
          return;
        }
        await this.createNewRoom(arg);
        return;
      }
      default:
        this.showToast(`Unknown command: ${cmd} (try /help)`, "warning");
    }
  }

  private async stepRoom(delta: -1 | 1): Promise<void> {
    if (this.state.rooms.length < 2) return;
    const idx = this.state.rooms.findIndex((r) => r.roomId === this.state.activeRoomId);
    const nextIdx = idx < 0 ? 0 : (idx + delta + this.state.rooms.length) % this.state.rooms.length;
    const next = this.state.rooms[nextIdx];
    if (next) await this.selectRoom(next.roomId);
  }

  private scrollActiveRoom(deltaLines: number, coalesce = false): void {
    if (deltaLines === 0) return;
    const cache = activeRoomCache(this.state);
    if (!cache) return;
    const maxOffset = this.lastGeometry?.maxScrollOffset ?? 0;
    const next = Math.max(0, Math.min(maxOffset, cache.scrollOffset + deltaLines));
    if (next === cache.scrollOffset) {
      if (deltaLines > 0 && cache.more && !cache.loadingOlder) void this.loadOlderMessages();
      return;
    }
    cache.scrollOffset = next;
    if (next === 0 && this.state.activeRoomId) {
      clearRoomUnread(this.state, this.state.activeRoomId);
      const newest = cache.messages.at(-1);
      if (newest) void this.client.markRead(this.state.activeRoomId, newest.id).catch(() => {});
    }
    if (deltaLines > 0 && cache.more && !cache.loadingOlder && maxOffset - next <= AUTO_LOAD_TOP_THRESHOLD) {
      void this.loadOlderMessages();
    }
    if (coalesce) this.schedulePaint();
    else this.paint();
  }

  private async loadOlderMessages(): Promise<void> {
    const roomId = this.state.activeRoomId;
    const cache = activeRoomCache(this.state);
    if (!roomId || !cache || !cache.more || cache.loadingOlder) return;
    const oldest = cache.messages[0];
    if (!oldest) return;
    cache.loadingOlder = true;
    this.syncSpinner();
    this.paint();
    try {
      await this.loadRoomView(roomId, { before: oldest.id });
    } catch (error) {
      cache.loadingOlder = false;
      this.syncSpinner();
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
      this.paint();
    }
  }

  private async toggleReaction(messageId: string, emoji: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) return;
    try {
      await this.client.react(roomId, messageId, emoji, crypto.randomUUID());
      this.showToast(`Reacted ${emoji}`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async decideJoin(requestId: string, decision: "admit" | "decline"): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) return;
    try {
      const everything = activeRoomCache(this.state)?.waiting.find((r) => r.id === requestId)?.everything === true;
      await this.client.decideJoinRequest(roomId, requestId, decision, everything);
      this.showToast(
        decision === "decline" ? "Declined join request" : everything ? "Admitted, with the earlier messages" : "Admitted member",
        "success",
      );
      const rooms = await this.client.rooms();
      applyRoomsSnapshot(this.state, rooms);
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async createNewRoom(title: string): Promise<void> {
    let displayName = "User";
    try {
      displayName = userInfo().username || "User";
    } catch {
      // Fallback name.
    }
    try {
      const created = await this.client.createRoom({ title, name: displayName });
      const rooms = await this.client.rooms();
      applyRoomsSnapshot(this.state, rooms, created.roomId);
      await this.selectRoom(created.roomId);
      this.showToast(`Created room "${title}"`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async openActiveRoomInBrowser(): Promise<void> {
    try {
      const url = await this.client.browserLink(this.state.activeRoomId ?? undefined);
      const opened = this.openBrowser(url);
      copyTextToClipboard(url, (seq) => this.frame.writeRaw(seq));
      this.showToast(opened ? "Opened room in browser" : `Browser link copied: ${truncate(url, 32)}`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async pasteClipboardImage(): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) {
      this.showToast("Select a room before attaching an image", "warning");
      return;
    }
    this.showToast("Reading clipboard image…", "info");
    try {
      const img = await this.readClipboardImg();
      if (!img) {
        this.showToast("No image on clipboard", "warning");
        return;
      }
      const ref = await this.client.uploadFile(roomId, img.bytes, img.name);
      this.state.stagedAttachments.push({
        sha256: ref.sha256,
        name: ref.name,
        size: ref.size,
        type: ref.type,
      });
      this.showToast(`Attached ${ref.name}`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async attachLocalFile(rawPath: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) {
      this.showToast("Select a room first", "warning");
      return;
    }
    const clean = rawPath.replace(/^["']|["']$/g, "");
    const full = resolve(clean);
    try {
      const stat = statSync(full);
      if (!stat.isFile()) throw new Error("Path is not a regular file.");
      if (stat.size > MAX_CLIPBOARD_IMAGE_BYTES) throw new Error("File exceeds the 10 MB attachment limit.");
      const bytes = new Uint8Array(readFileSync(full));
      const ref = await this.client.uploadFile(roomId, bytes, basename(full));
      this.state.stagedAttachments.push({
        sha256: ref.sha256,
        name: ref.name,
        size: ref.size,
        type: ref.type,
      });
      this.showToast(`Attached ${ref.name}`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async requestFile(sha256: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) return;
    this.state.fetchingFiles.add(sha256);
    bumpRoomRevision(this.state, roomId);
    this.paint();
    try {
      await this.client.wantFile(roomId, sha256);
      this.showToast("Requested file from peers…", "info");
    } catch (error) {
      this.state.fetchingFiles.delete(sha256);
      bumpRoomRevision(this.state, roomId);
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private scheduleVisibleImageDecodes(forceRerender: boolean): void {
    const roomId = this.state.activeRoomId;
    const cache = activeRoomCache(this.state);
    if (!roomId || !cache || this.frame.theme.graphics === "none" || this.state.imageMode === "off") return;

    const maxCols = Math.max(12, Math.min(60, (this.lastGeometry?.mainWidth ?? 76) - 8));
    const maxRows = this.state.imageMode === "compact" ? 8 : 14;
    const { width: cellWidth, height: cellHeight } = this.frame.theme.cellSize;
    const backgroundRgb = this.frame.theme.backgroundRgb;
    const protocol = this.frame.theme.graphics;

    const candidates: string[] = [];
    for (const msg of roomTimeline(cache)) {
      if (msg.deleted || !msg.attachments?.length) continue;
      for (const att of msg.attachments) {
        if (!isImageAttachment(att)) continue;
        if (!cache.files[att.sha256]?.held) continue;
        if (this.state.collapsedImages.has(att.sha256)) continue;
        if (!forceRerender && this.state.renderedImages.has(att.sha256)) continue;
        if (this.decodingImages.has(att.sha256)) continue;
        candidates.push(att.sha256);
      }
    }

    for (const sha of candidates) {
      this.decodingImages.add(sha);
      void (async () => {
        try {
          let bytes = this.rawImageBytes.get(sha);
          if (!bytes) {
            const fetched = await this.client.fetchFile(roomId, sha);
            if (!fetched) return;
            bytes = fetched;
            this.rawImageBytes.set(sha, bytes);
          }
          const rendered = await prepareTerminalImage(bytes, {
            maxCols,
            maxRows,
            cellWidth,
            cellHeight,
            backgroundRgb,
            protocol,
            kittyImageId: this.nextKittyId++,
          });
          if (rendered && !this.stopped) {
            this.state.renderedImages.set(sha, rendered);
            this.state.fetchingFiles.delete(sha);
            bumpRoomRevision(this.state, roomId);
            this.paint();
          }
        } catch {
          // Ignore malformed/unsupported images; file label remains visible.
        } finally {
          this.decodingImages.delete(sha);
        }
      })();
    }
  }

  // ── Lightbox & native file actions ────────────────────────────────────────

  async openLightbox(image: LightboxImage): Promise<void> {
    this.palette = null;
    this.state.helpOpen = false;
    this.state.lightbox = image;
    this.state.lightboxRendered = null;
    this.state.lightboxLoading = true;
    this.frame.invalidate();
    this.syncSpinner();
    this.paint();
    await this.renderLightboxImage(image);
  }

  closeLightbox(): void {
    if (!this.state.lightbox) return;
    this.state.lightbox = null;
    this.state.lightboxRendered = null;
    this.state.lightboxLoading = false;
    this.frame.invalidate();
    this.syncSpinner();
    this.paint();
  }

  private async stepLightbox(delta: -1 | 1): Promise<void> {
    const lb = this.state.lightbox;
    if (!lb) return;
    const cache = this.state.caches.get(lb.roomId);
    if (!cache) return;
    const gallery = roomHeldImages(cache);
    if (gallery.length < 2) return;
    const idx = gallery.findIndex((g) => g.sha256 === lb.sha256);
    const next = gallery[(idx + delta + gallery.length) % gallery.length];
    if (next) await this.openLightbox(next);
  }

  private async renderLightboxImage(image: LightboxImage): Promise<void> {
    try {
      let bytes = this.rawImageBytes.get(image.sha256);
      if (!bytes) {
        const fetched = await this.client.fetchFile(image.roomId, image.sha256);
        if (!fetched) {
          this.state.lightboxLoading = false;
          this.syncSpinner();
          this.paint();
          return;
        }
        bytes = fetched;
        this.rawImageBytes.set(image.sha256, bytes);
      }
      const { width, height } = this.frame.viewport();
      const rendered = await prepareTerminalImage(bytes, {
        maxCols: Math.max(16, width - 4),
        maxRows: Math.max(6, height - 4),
        cellWidth: this.frame.theme.cellSize.width,
        cellHeight: this.frame.theme.cellSize.height,
        backgroundRgb: this.frame.theme.backgroundRgb,
        protocol: this.frame.theme.graphics,
        kittyImageId: this.nextKittyId++,
        maxPixelSide: 1_600,
      });
      if (this.stopped || this.state.lightbox?.sha256 !== image.sha256) return;
      this.state.lightboxRendered = rendered;
      this.state.lightboxLoading = false;
      this.syncSpinner();
      this.paint();
    } catch {
      if (this.state.lightbox?.sha256 === image.sha256) {
        this.state.lightboxLoading = false;
        this.syncSpinner();
        this.paint();
      }
    }
  }

  private async openFileExternally(roomId: string, sha256: string, name: string): Promise<void> {
    try {
      let bytes = this.rawImageBytes.get(sha256);
      if (!bytes) {
        const fetched = await this.client.fetchFile(roomId, sha256);
        if (!fetched) {
          this.showToast("File not stored locally yet — fetch it first", "warning");
          return;
        }
        bytes = fetched;
        this.rawImageBytes.set(sha256, bytes);
      }
      const res = openBytesInNativeViewer(bytes, name, sha256);
      this.showToast(res.ok ? `Opened ${name}` : `Saved to ${res.filePath}`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async saveRoomFile(roomId: string, sha256: string, name: string): Promise<void> {
    try {
      const bytes = this.rawImageBytes.get(sha256) ?? (await this.client.fetchFile(roomId, sha256));
      if (!bytes) {
        this.showToast("File not stored locally yet — fetch it first", "warning");
        return;
      }
      const safeName = basename(name).replace(/[^A-Za-z0-9._-]+/g, "_") || "download";
      const dest = join(process.cwd(), safeName);
      writeFileSync(dest, bytes);
      this.showToast(`Saved ${safeName}`, "success");
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  // ── Phase 2 Drawers ───────────────────────────────────────────────────────

  toggleDrawer(kind: DrawerKind): void {
    this.palette = null;
    this.state.helpOpen = false;
    if (this.state.drawer === kind) {
      this.state.drawer = null;
      this.state.drawerFocus = false;
      this.state.decisionMultiPicks.clear();
    } else {
      this.state.drawer = kind;
      this.state.drawerFocus = true;
      this.state.drawerSelected = 0;
      this.state.decisionMultiPicks.clear();
    }
    this.paint();
  }

  private async handleDrawerKey(key: KeypressInfo): Promise<void> {
    if (key.name === "escape") {
      this.state.drawer = null;
      this.state.drawerFocus = false;
      this.state.decisionMultiPicks.clear();
      this.paint();
      return;
    }
    const count = drawerItemCount(this.state);
    if (key.name === "up") {
      if (count > 0) {
        this.state.drawerSelected = (this.state.drawerSelected - 1 + count) % count;
        this.state.decisionMultiPicks.clear();
        this.paint();
      }
      return;
    }
    if (key.name === "down") {
      if (count > 0) {
        this.state.drawerSelected = (this.state.drawerSelected + 1) % count;
        this.state.decisionMultiPicks.clear();
        this.paint();
      }
      return;
    }
    if (key.name === "return") {
      await this.activateDrawerItem();
      return;
    }
    if (key.name === "space" && this.state.drawer === "tasks") {
      await this.cycleSelectedTask();
    }
  }

  private async handleDrawerText(text: string): Promise<void> {
    if (text === "q") {
      this.state.drawer = null;
      this.state.drawerFocus = false;
      this.paint();
      return;
    }
    const count = drawerItemCount(this.state);
    if (text === "k" && count > 0) {
      this.state.drawerSelected = (this.state.drawerSelected - 1 + count) % count;
      this.state.decisionMultiPicks.clear();
      this.paint();
      return;
    }
    if (text === "j" && count > 0) {
      this.state.drawerSelected = (this.state.drawerSelected + 1) % count;
      this.state.decisionMultiPicks.clear();
      this.paint();
      return;
    }
    if (this.state.drawer === "decisions") {
      const cache = activeRoomCache(this.state);
      const list = orderedDecisions(cache);
      const dec = list[this.state.drawerSelected];
      if (!dec || dec.state !== "open") return;
      if (/^[1-9]$/.test(text)) {
        const opt = dec.options[Number(text) - 1];
        if (opt) await this.voteOnDecision(dec.id, opt.id, Boolean(dec.multiSelect));
        return;
      }
      if (text === "c" || text === "w") {
        await this.finishDecision(dec.id, text === "c" ? "close" : "withdraw");
      }
      return;
    }
    if (this.state.drawer === "tasks") {
      if (text === " ") await this.cycleSelectedTask();
      else if (text === "x") await this.removeSelectedTask();
      return;
    }
    if (this.state.drawer === "members") {
      const cache = activeRoomCache(this.state);
      const req = cache?.waiting[this.state.drawerSelected];
      if (req && (text === "a" || text === "d")) {
        await this.decideJoin(req.id, text === "a" ? "admit" : "decline");
      }
      return;
    }
    if (this.state.drawer === "files") {
      const cache = activeRoomCache(this.state);
      const file = cache ? roomFilesList(cache)[this.state.drawerSelected] : undefined;
      if (!file || !this.state.activeRoomId) return;
      if (text === "o") await this.openFileExternally(this.state.activeRoomId, file.sha256, file.name);
      else if (text === "f" && !file.held) await this.requestFile(file.sha256);
      else if (text === "s" && file.held) await this.saveRoomFile(this.state.activeRoomId, file.sha256, file.name);
      else if (text === "z" && file.held && file.isImage) {
        await this.openLightbox({ roomId: this.state.activeRoomId, sha256: file.sha256, name: file.name, size: file.size });
      }
    }
  }

  private async handleDrawerHit(hit: string): Promise<void> {
    if (hit === "drawer:close") {
      this.state.drawer = null;
      this.state.drawerFocus = false;
      this.paint();
      return;
    }
    if (hit.startsWith("drawer:toggle:")) {
      this.toggleDrawer(hit.slice("drawer:toggle:".length) as DrawerKind);
      return;
    }
    if (hit.startsWith("drawer:tab:")) {
      const kind = hit.slice("drawer:tab:".length) as DrawerKind;
      this.state.drawer = kind;
      this.state.drawerFocus = true;
      this.state.drawerSelected = 0;
      this.state.decisionMultiPicks.clear();
      this.paint();
      return;
    }
    if (hit.startsWith("drawer:select:")) {
      this.state.drawerSelected = Number.parseInt(hit.slice("drawer:select:".length), 10) || 0;
      this.state.drawerFocus = true;
      this.state.decisionMultiPicks.clear();
      this.paint();
      return;
    }
    if (hit.startsWith("drawer:pick:")) {
      this.state.drawerSelected = Number.parseInt(hit.slice("drawer:pick:".length), 10) || 0;
      await this.activateDrawerItem();
      return;
    }
    if (hit.startsWith("drawer:vote-submit:")) {
      const decId = hit.slice("drawer:vote-submit:".length);
      await this.submitMultiVote(decId);
      return;
    }
    if (hit.startsWith("drawer:vote:")) {
      const rest = hit.slice("drawer:vote:".length);
      const sep = rest.indexOf(":");
      if (sep > 0) {
        const decId = rest.slice(0, sep);
        const optId = rest.slice(sep + 1);
        const dec = orderedDecisions(activeRoomCache(this.state)).find((d) => d.id === decId);
        if (dec && dec.state === "open") await this.voteOnDecision(decId, optId, Boolean(dec.multiSelect));
      }
      return;
    }
    if (hit.startsWith("drawer:dec-close:")) {
      await this.finishDecision(hit.slice("drawer:dec-close:".length), "close");
      return;
    }
    if (hit.startsWith("drawer:dec-withdraw:")) {
      await this.finishDecision(hit.slice("drawer:dec-withdraw:".length), "withdraw");
      return;
    }
    if (hit.startsWith("drawer:task:")) {
      const idx = Number.parseInt(hit.slice("drawer:task:".length), 10) || 0;
      const already = this.state.drawerSelected === idx;
      this.state.drawerSelected = idx;
      this.state.drawerFocus = true;
      if (already) await this.cycleSelectedTask();
      else this.paint();
      return;
    }
    if (hit.startsWith("drawer:member:")) {
      const name = hit.slice("drawer:member:".length);
      this.composer.insert(`@${name} `);
      this.state.drawerFocus = false;
      this.paint();
      return;
    }
    if (hit.startsWith("drawer:file:")) {
      this.state.drawerSelected = Number.parseInt(hit.slice("drawer:file:".length), 10) || 0;
      this.state.drawerFocus = true;
      this.paint();
    }
  }

  private async activateDrawerItem(): Promise<void> {
    const cache = activeRoomCache(this.state);
    if (this.state.drawer === "needs") {
      const entry = allNeedsEntries(this.state)[this.state.drawerSelected];
      if (!entry) return;
      await this.selectRoom(entry.roomId);
      if (entry.item.kind === "decision") {
        this.state.drawer = "decisions";
        this.state.drawerSelected = 0;
        this.state.drawerFocus = true;
      } else if (entry.item.kind === "task") {
        this.state.drawer = "tasks";
        this.state.drawerSelected = 0;
        this.state.drawerFocus = true;
      } else {
        this.state.drawer = null;
        this.state.drawerFocus = false;
      }
      this.paint();
      return;
    }
    if (this.state.drawer === "decisions") {
      const dec = orderedDecisions(cache)[this.state.drawerSelected];
      if (dec && dec.state === "open" && dec.multiSelect && this.state.decisionMultiPicks.size > 0) {
        await this.submitMultiVote(dec.id);
      }
      return;
    }
    if (this.state.drawer === "tasks") {
      await this.cycleSelectedTask();
      return;
    }
    if (this.state.drawer === "members" && cache) {
      const idx = this.state.drawerSelected - cache.waiting.length;
      const ordered = [...cache.members.filter((m) => m.role === "human"), ...cache.members.filter((m) => m.role === "agent")];
      const member = idx >= 0 ? ordered[idx] : undefined;
      if (member) {
        this.composer.insert(`@${member.name} `);
        this.state.drawerFocus = false;
        this.paint();
      }
      return;
    }
    if (this.state.drawer === "files" && cache && this.state.activeRoomId) {
      const file = roomFilesList(cache)[this.state.drawerSelected];
      if (!file) return;
      if (file.held) await this.openFileExternally(this.state.activeRoomId, file.sha256, file.name);
      else await this.requestFile(file.sha256);
    }
  }

  private async voteOnDecision(decisionId: string, optionId: string, multiSelect: boolean): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) return;
    if (multiSelect) {
      if (this.state.decisionMultiPicks.has(optionId)) this.state.decisionMultiPicks.delete(optionId);
      else this.state.decisionMultiPicks.add(optionId);
      this.paint();
      return;
    }
    try {
      await this.client.mutateDecision(roomId, {
        requestId: crypto.randomUUID(),
        action: "vote",
        decisionId,
        optionId,
      });
      this.showToast("Vote submitted", "success");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async submitMultiVote(decisionId: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId || this.state.decisionMultiPicks.size === 0) return;
    const optionIds = [...this.state.decisionMultiPicks];
    try {
      await this.client.mutateDecision(roomId, {
        requestId: crypto.randomUUID(),
        action: "vote",
        decisionId,
        optionIds,
      });
      this.state.decisionMultiPicks.clear();
      this.showToast("Votes submitted", "success");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async finishDecision(decisionId: string, action: "close" | "withdraw"): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) return;
    try {
      await this.client.mutateDecision(roomId, {
        requestId: crypto.randomUUID(),
        action,
        decisionId,
      });
      this.showToast(action === "close" ? "Decision closed" : "Decision withdrawn", "success");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async openNewDecision(raw: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) {
      this.showToast("Select a room first", "warning");
      return;
    }
    const parts = raw.split("|").map((p) => p.trim()).filter(Boolean);
    const question = parts[0];
    const options = parts.slice(1);
    if (!question || options.length < 2) {
      this.showToast("Usage: /decide Question | Option A | Option B", "warning");
      return;
    }
    try {
      await this.client.mutateDecision(roomId, {
        requestId: crypto.randomUUID(),
        action: "open",
        question,
        options,
      });
      this.state.drawer = "decisions";
      this.state.drawerSelected = 0;
      this.state.drawerFocus = true;
      this.showToast("Opened decision", "success");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async addTask(title: string): Promise<void> {
    const roomId = this.state.activeRoomId;
    if (!roomId) {
      this.showToast("Select a room first", "warning");
      return;
    }
    if (!title.trim()) {
      this.showToast("Usage: /task <title>", "warning");
      return;
    }
    try {
      await this.client.mutateTask(roomId, {
        requestId: crypto.randomUUID(),
        change: { title: title.trim(), status: "todo" },
      });
      this.state.drawer = "tasks";
      this.state.drawerFocus = true;
      this.showToast(`Added task "${truncate(title.trim(), 24)}"`, "success");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async cycleSelectedTask(): Promise<void> {
    const roomId = this.state.activeRoomId;
    const cache = activeRoomCache(this.state);
    if (!roomId || !cache) return;
    const task = orderedTasks(cache)[this.state.drawerSelected];
    if (!task) return;
    const next = nextTaskStatus(task.status);
    try {
      await this.client.mutateTask(roomId, {
        requestId: crypto.randomUUID(),
        taskId: task.id,
        change: { status: next },
      });
      this.showToast(`Task → ${next}`, "success");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private async removeSelectedTask(): Promise<void> {
    const roomId = this.state.activeRoomId;
    const cache = activeRoomCache(this.state);
    if (!roomId || !cache) return;
    const task = orderedTasks(cache)[this.state.drawerSelected];
    if (!task) return;
    try {
      await this.client.mutateTask(roomId, {
        requestId: crypto.randomUUID(),
        taskId: task.id,
        removed: true,
      });
      this.showToast("Task removed", "info");
      await this.loadRoomView(roomId);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "danger");
    }
  }

  private showToast(text: string, tone: "info" | "success" | "warning" | "danger"): void {
    this.state.toast = { text, tone };
    clearTimeout(this.toastTimer ?? undefined);
    this.toastTimer = setTimeout(() => {
      this.state.toast = null;
      this.toastTimer = null;
      this.paint();
    }, TOAST_TTL_MS);
    this.paint();
  }

  private updateTitle(): void {
    const active = activeRoomSummary(this.state);
    this.frame.setTitle(active ? `Meshrooms — #${roomDisplayTitle(active)}` : "Meshrooms");
  }
}

export type { FrameOutput, RoomMessageRecord };

function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}
