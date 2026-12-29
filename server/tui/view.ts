/**
 * Pure presentation layer for the Meshrooms Phase 1 TUI.
 *
 * Turns `(TuiState, ComposerBuffer, PaletteState, width, height, TuiTheme)`
 * into a complete `FramePayload` (`rows`, `cursor`, `pixels`) plus geometry
 * metadata for pointer hit-testing and scrolling.
 */

import type { ReactionChip, RoomMessageRecord, RoomSummary } from "./client";
import { SIDE_PANE_DOCK_MIN_WIDTH, SIDE_PANE_WIDTH, orderedDecisions, renderDrawerPanel } from "./drawers";
import {
  activeRoomCache,
  activeRoomSummary,
  allNeedsEntries,
  isImageFile,
  roomDisplayTitle,
  roomHeldImages,
  roomTimeline,
  type RoomCache,
  type TuiState,
} from "./state";
import type { ComposerBuffer } from "./term/composer";
import {
  buildPalettePanel,
  type FramePayload,
  type PaletteState,
  type PixelPlacement,
} from "./term/frame";
import {
  EMPTY_LINE,
  fitLine,
  layoutComposer,
  lineWidth,
  renderCodeBlock,
  renderProse,
  seg,
  splitMarkdownBlocks,
  spread,
  truncate,
  wrapPlain,
  type ComposerLayout,
  type Line,
  type Seg,
} from "./term/line";
import type { Style, Tone, TuiTheme } from "./term/theme";
import { graphemes, stringWidth } from "./term/width";

export const RAIL_MIN_WIDTH = 100;
export const RAIL_WIDTH = 24;
const MAX_COMPOSER_ROWS = 6;

export interface ViewGeometry {
  readonly width: number;
  readonly height: number;
  readonly railWidth: number;
  readonly mainLeft: number;
  readonly mainWidth: number;
  readonly transcriptTop: number;
  readonly transcriptHeight: number;
  readonly totalTranscriptLines: number;
  readonly maxScrollOffset: number;
  readonly composerTop: number;
  readonly composerRows: number;
  readonly composerScroll: number;
  readonly composerWidth: number;
  readonly composerLayout: ComposerLayout;
}

export interface BuiltView {
  readonly frame: FramePayload;
  readonly geometry: ViewGeometry;
}

interface ImageAnchor {
  readonly sha256: string;
  readonly bodyLineIndex: number;
  readonly rows: number;
  readonly cols: number;
}

const SPINNER_BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_ASCII = ["-", "\\", "|", "/"] as const;

function spinnerGlyph(state: TuiState, theme: TuiTheme): string {
  const frames = theme.capabilities.braille ? SPINNER_BRAILLE : SPINNER_ASCII;
  return frames[state.spinnerTick % frames.length] ?? frames[0];
}

export const isImageAttachment = isImageFile;

function formatClock(atMs: number): string {
  const date = new Date(atMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function badgeForRoom(room: RoomSummary): { readonly text: string; readonly tone: Tone } | null {
  const waiting = room.waiting?.length ?? 0;
  if (waiting > 0) return { text: `!${waiting}`, tone: "warning" };
  if (room.mentions > 0) return { text: `@${room.mentions}`, tone: "accent" };
  if (room.unread > 0) return { text: `${room.unread}`, tone: "strong" };
  return null;
}

function buildHeader(state: TuiState, width: number, showRail: boolean, theme: TuiTheme): Line {
  const bg: Style | undefined = theme.rich ? { bg: "surface" } : undefined;
  const active = activeRoomSummary(state);
  const cache = activeRoomCache(state);
  const left: Seg[] = [seg(" meshrooms", { ...bg, fg: "accent", bold: true })];

  if (active) {
    const title = roomDisplayTitle(active);
    left.push(seg("  # ", { ...bg, fg: "faint" }));
    left.push(seg(truncate(title, Math.max(10, Math.floor(width * 0.35))), { ...bg, fg: "strong", bold: true }));
    const online = (cache?.members ?? active.members).filter((m) => m.online).length;
    const dotTone: Tone = active.state === "joined" ? (active.connected ? "success" : "warning") : "danger";
    const statusText = active.state === "joined" ? `${online} online` : active.state;
    left.push(seg("  ● ", { ...bg, fg: dotTone }));
    left.push(seg(statusText, { ...bg, fg: "muted" }));
  } else {
    left.push(seg("  no room selected", { ...bg, fg: "muted" }));
  }

  // On narrow screens, summarize other rooms' unread/waiting badges in the header.
  if (!showRail) {
    let otherMentions = 0;
    let otherWaiting = 0;
    let otherUnread = 0;
    for (const r of state.rooms) {
      if (r.roomId === state.activeRoomId) continue;
      otherWaiting += r.waiting?.length ?? 0;
      otherMentions += r.mentions;
      otherUnread += r.unread;
    }
    if (otherWaiting > 0 || otherMentions > 0 || otherUnread > 0) {
      left.push(seg("  [", { ...bg, fg: "faint" }, "cmd:rooms"));
      const parts: Seg[] = [];
      if (otherWaiting > 0) parts.push(seg(`!${otherWaiting}`, { ...bg, fg: "warning", bold: true }, "cmd:rooms"));
      if (otherMentions > 0) parts.push(seg(`@${otherMentions}`, { ...bg, fg: "accent", bold: true }, "cmd:rooms"));
      if (otherUnread > 0 && otherMentions === 0 && otherWaiting === 0) {
        parts.push(seg(`${otherUnread}`, { ...bg, fg: "strong", bold: true }, "cmd:rooms"));
      }
      parts.forEach((p, idx) => {
        if (idx > 0) left.push(seg(" ", bg, "cmd:rooms"));
        left.push(p);
      });
      left.push(seg("]", { ...bg, fg: "faint" }, "cmd:rooms"));
    }
  }

  const right: Seg[] = [];
  const activeLoading = Boolean(active && state.loadingRooms.has(active.roomId));
  if (state.bootstrapping || activeLoading) {
    right.push(seg(`${spinnerGlyph(state, theme)} loading `, { ...bg, fg: "accent", bold: true }));
  } else if (state.connection !== "connected") {
    const tone: Tone = state.connection === "disconnected" ? "danger" : "warning";
    right.push(seg(`${state.connection} `, { ...bg, fg: tone, bold: true }));
  }
  const needsCount = allNeedsEntries(state).length;
  const openDecCount = cache ? orderedDecisions(cache).filter((d) => d.state === "open").length : 0;
  const openTaskCount = cache ? cache.tasks.filter((t) => t.status !== "done").length : 0;
  if (width >= 90) {
    if (needsCount > 0 || state.drawer === "needs") {
      const activeChip = state.drawer === "needs";
      right.push(
        seg(
          `[!${needsCount} Needs]`,
          { ...bg, fg: activeChip ? "accent" : "warning", bold: activeChip || needsCount > 0 },
          "drawer:toggle:needs",
        ),
      );
      right.push(seg(" ", bg));
    }
    if (active) {
      const decActive = state.drawer === "decisions";
      right.push(
        seg(
          openDecCount > 0 ? `[Dec ${openDecCount}]` : "[Dec]",
          { ...bg, fg: decActive ? "accent" : openDecCount > 0 ? "warning" : "muted", bold: decActive },
          "drawer:toggle:decisions",
        ),
      );
      right.push(seg(" ", bg));
      const taskActive = state.drawer === "tasks";
      right.push(
        seg(
          openTaskCount > 0 ? `[Tasks ${openTaskCount}]` : "[Tasks]",
          { ...bg, fg: taskActive ? "accent" : "muted", bold: taskActive },
          "drawer:toggle:tasks",
        ),
      );
      right.push(seg(" ", bg));
    }
  }
  right.push(seg("[Ctrl+K]", { ...bg, fg: "muted" }, "cmd:rooms"));
  right.push(seg(" ", bg));
  if (active) {
    right.push(seg("[o web]", { ...bg, fg: "accentSoft" }, "cmd:open"));
    right.push(seg(" ", bg));
  }
  return spread(left, right, width, bg);
}

function buildRailLines(state: TuiState, height: number, theme: TuiTheme): Line[] {
  const inner = RAIL_WIDTH - 1; // rightmost column is the vertical divider
  const railBg: Style | undefined = theme.rich ? { bg: "rail" } : undefined;
  const activeBg: Style | undefined = theme.rich ? { bg: "railActive" } : { inverse: true };
  const rows: Line[] = [];

  rows.push([
    ...fitLine([seg(` ROOMS (${state.rooms.length})`, { ...railBg, fg: "railMuted", bold: true })], inner, railBg),
    seg("│", { fg: "faint" }),
  ]);

  const footerHeight = 3;
  const listBudget = Math.max(0, height - 1 - footerHeight);

  const visibleRooms = state.rooms.slice(0, listBudget);
  for (const room of visibleRooms) {
    const selected = room.roomId === state.activeRoomId;
    const loading = state.loadingRooms.has(room.roomId);
    const hit = `room:${room.roomId}`;
    const fill = selected ? activeBg : railBg;
    const badge = badgeForRoom(room);
    const badgeWidth = badge ? stringWidth(badge.text) + 2 : 0;
    const prefix = loading ? ` ${spinnerGlyph(state, theme)} ` : selected ? " ▸ " : "   ";
    const nameWidth = Math.max(4, inner - stringWidth(prefix) - badgeWidth - 1);
    const title = truncate(roomDisplayTitle(room), nameWidth);
    const left: Seg[] = [
      seg(prefix, { ...fill, fg: loading || selected ? "accent" : "railMuted", bold: loading || selected }, hit),
      seg(
        title,
        { ...fill, fg: selected || room.unread > 0 ? "railText" : "railMuted", bold: selected || room.unread > 0 },
        hit,
      ),
    ];
    const right: Seg[] = badge
      ? [seg(`${badge.text} `, { ...fill, fg: badge.tone, bold: true }, hit)]
      : [];
    rows.push([
      ...spread(left, right, inner, fill).map((part) => (part.hit ? part : { ...part, hit })),
      seg("│", { fg: "faint" }),
    ]);
  }

  if (state.rooms.length > listBudget && listBudget > 0) {
    rows[rows.length - 1] = [
      ...fitLine([seg(`   +${state.rooms.length - listBudget + 1} more (Ctrl+K)`, { ...railBg, fg: "railMuted" }, "cmd:rooms")], inner, railBg),
      seg("│", { fg: "faint" }),
    ];
  }

  while (rows.length < Math.max(1, height - footerHeight)) {
    rows.push([...fitLine([], inner, railBg), seg("│", { fg: "faint" })]);
  }

  // Rail footer
  if (height >= 4) {
    rows.push([seg("─".repeat(inner), { ...railBg, fg: "railMuted" }), seg("┤", { fg: "faint" })]);
    const daemonTone: Tone =
      state.connection === "connected" ? "success" : state.connection === "disconnected" ? "danger" : "warning";
    const daemonLabel = state.daemonPort ? `daemon :${state.daemonPort}` : state.connection;
    rows.push([
      ...fitLine([seg(" ● ", { ...railBg, fg: daemonTone }), seg(truncate(daemonLabel, inner - 4), { ...railBg, fg: "railMuted" })], inner, railBg),
      seg("│", { fg: "faint" }),
    ]);
    rows.push([
      ...fitLine([seg("   Ctrl+B hide rail", { ...railBg, fg: "railMuted" }, "cmd:rail")], inner, railBg),
      seg("│", { fg: "faint" }),
    ]);
  }

  return rows.slice(0, height);
}

function buildJoinBanner(cache: RoomCache, width: number, theme: TuiTheme): Line[] {
  const first = cache.waiting[0];
  if (!first) return [];
  const bg: Style | undefined = theme.rich ? { bg: "surface" } : undefined;
  const extra = cache.waiting.length > 1 ? ` (+${cache.waiting.length - 1})` : "";
  const kind = first.kind ? ` (${first.kind}${first.everything ? ", gets earlier messages" : ""})` : "";
  const left: Seg[] = [
    seg(" ! ", { ...bg, fg: "warning", bold: true }),
    seg(truncate(`Join request: ${first.name}${kind}${extra}`, Math.max(12, width - 26)), { ...bg, fg: "warning" }),
  ];
  const right: Seg[] = [
    seg(" [a] Admit ", { ...bg, fg: "success", bold: true }, `admit:${first.id}`),
    seg(" ", bg),
    seg(" [d] Decline ", { ...bg, fg: "danger" }, `decline:${first.id}`),
    seg(" ", bg),
  ];
  return [spread(left, right, width, bg)];
}

function renderMessageLines(
  msg: RoomMessageRecord,
  indexById: ReadonlyMap<string, RoomMessageRecord>,
  reactions: readonly ReactionChip[] | undefined,
  cache: RoomCache,
  state: TuiState,
  width: number,
  theme: TuiTheme,
  anchors: ImageAnchor[],
  baseLineIndex: number,
): Line[] {
  const lines: Line[] = [];
  const innerWidth = Math.max(16, width - 2);

  // Author header line
  const nameTone: Tone = msg.own ? "user" : msg.role === "agent" ? "agent" : "strong";
  const headerLeft: Seg[] = [seg("  "), seg(msg.author, { fg: nameTone, bold: true }, `msg:${msg.id}`)];
  if (msg.role === "agent") {
    const op = msg.operatorName ? ` · ${msg.operatorName}` : "";
    headerLeft.push(seg(` [agent${op}]`, { fg: "muted" }));
  }
  if (msg.topicTag) {
    headerLeft.push(seg(` #${msg.topicTag}`, { fg: "accentSoft" }));
  }
  headerLeft.push(seg(`  ${formatClock(msg.atMs)}`, { fg: "faint" }));
  if (msg.pending) headerLeft.push(seg("  sending…", { fg: "warning", italic: true }));
  else if (msg.failed) headerLeft.push(seg(`  failed: ${truncate(msg.failed, 32)}`, { fg: "danger" }));
  lines.push(headerLeft);

  if (msg.deleted) {
    lines.push([seg("  "), seg("Message deleted", { fg: "faint", italic: true })]);
    return lines;
  }

  // Reply quote line
  if (msg.replyTo) {
    const target = indexById.get(msg.replyTo);
    const snippet = target
      ? `${target.author}: ${target.deleted ? "deleted" : target.text.replace(/\s+/g, " ").trim()}`
      : `message ${msg.replyTo.slice(0, 8)}`;
    lines.push([seg("  ↳ ", { fg: "faint" }), seg(truncate(snippet, Math.max(8, innerWidth - 4)), { fg: "muted", italic: true })]);
  }

  // Body (markdown + highlighted fenced code blocks)
  if (msg.text.trim()) {
    const blocks = splitMarkdownBlocks(msg.text);
    let codeIndex = 0;
    for (const block of blocks) {
      if (block.type === "code") {
        lines.push(...renderCodeBlock(block, `copy:${msg.id}:${codeIndex}`, innerWidth, theme, 2));
        codeIndex += 1;
      } else {
        lines.push(...renderProse(block.text, innerWidth, theme, 2));
      }
    }
  }

  // Card / HTML artifact fallback card
  if (msg.card) {
    const title = msg.card.title || msg.card.kind || "Artifact";
    const cardBg: Style | undefined = theme.rich ? { bg: "surface" } : undefined;
    lines.push([
      seg("  "),
      ...spread(
        [seg(` ↗ ${truncate(title, Math.max(8, innerWidth - 14))}`, { ...cardBg, fg: "accent" }, "cmd:open")],
        [seg(" [o open] ", { ...cardBg, fg: "accentSoft" }, "cmd:open")],
        Math.max(16, innerWidth - 2),
        cardBg,
      ),
    ]);
  }

  // Attachments (polished monochrome header cards, zoom/open/hide controls, breathing room between stacked images)
  if (msg.attachments?.length) {
    const cardWidth = Math.max(18, innerWidth - 2);
    const cardBg: Style | undefined = theme.rich ? { bg: "surface" } : undefined;
    msg.attachments.forEach((att, attIdx) => {
      if (attIdx > 0) lines.push(EMPTY_LINE);
      const fileState = cache.files[att.sha256];
      const held = Boolean(fileState?.held);
      const isImg = isImageAttachment(att);
      if (isImg && held) {
        const rendered = state.renderedImages.get(att.sha256);
        const collapsed = state.imageMode === "off" || state.collapsedImages.has(att.sha256);
        const dims = rendered && rendered.sourceWidth > 0 ? ` · ${rendered.sourceWidth}×${rendered.sourceHeight}` : "";
        const meta = ` · ${formatBytes(att.size)}${dims}`;
        const actions: Seg[] = [
          seg("zoom", { ...cardBg, fg: "accentSoft" }, `img:zoom:${att.sha256}`),
          seg("  ", cardBg),
          seg("open", { ...cardBg, fg: "accentSoft" }, `img:open:${att.sha256}`),
          seg("  ", cardBg),
          seg(collapsed ? "show" : "hide", { ...cardBg, fg: "muted" }, `img:toggle:${att.sha256}`),
          seg(" ", cardBg),
        ];
        const nameRoom = Math.max(8, cardWidth - lineWidth(actions) - stringWidth(meta) - 5);
        const leftHead: Seg[] = [
          seg(" ▣ ", { ...cardBg, fg: "accent" }, `img:zoom:${att.sha256}`),
          seg(truncate(att.name, nameRoom), { ...cardBg, fg: "strong", bold: true }, `img:zoom:${att.sha256}`),
          seg(meta, { ...cardBg, fg: "muted" }),
        ];
        lines.push([seg("  "), ...spread(leftHead, actions, cardWidth, cardBg)]);
        if (!collapsed) {
          if (rendered) {
            const anchorStart = baseLineIndex + lines.length;
            anchors.push({
              sha256: att.sha256,
              bodyLineIndex: anchorStart,
              rows: rendered.rows,
              cols: rendered.cols,
            });
            const zoomHit = `img:zoom:${att.sha256}`;
            for (const imgRow of rendered.halfBlockLines) {
              lines.push([seg("  "), ...imgRow.map((part) => ({ ...part, hit: zoomHit }))]);
            }
          } else {
            lines.push([seg("  "), seg("Decoding image…", { fg: "faint", italic: true })]);
          }
        }
      } else if (isImg) {
        const fetching = state.fetchingFiles.has(att.sha256) || Boolean(fileState?.transfer);
        const leftHead: Seg[] = [
          seg(" ▣ ", { ...cardBg, fg: "muted" }),
          seg(truncate(att.name, Math.max(8, cardWidth - 26)), { ...cardBg, fg: "muted" }),
          seg(` · ${formatBytes(att.size)}`, { ...cardBg, fg: "faint" }),
        ];
        const rightHead: Seg[] = [
          seg(
            fetching ? "fetching… " : "fetch image ",
            { ...cardBg, fg: fetching ? "muted" : "accentSoft" },
            fetching ? undefined : `fetch:${att.sha256}`,
          ),
        ];
        lines.push([seg("  "), ...spread(leftHead, rightHead, cardWidth, cardBg)]);
      } else {
        const badge = held ? "saved" : "remote";
        const leftHead: Seg[] = [
          seg(" ▪ ", { ...cardBg, fg: "muted" }),
          seg(truncate(att.name, Math.max(8, cardWidth - 28)), { ...cardBg, fg: "text" }),
          seg(` · ${formatBytes(att.size)} · ${badge}`, { ...cardBg, fg: "faint" }),
        ];
        const rightHead: Seg[] = held
          ? [
              seg("open", { ...cardBg, fg: "accentSoft" }, `file:open:${att.sha256}`),
              seg("  ", cardBg),
              seg("save ", { ...cardBg, fg: "muted" }, `file:save:${att.sha256}`),
            ]
          : [seg("fetch ", { ...cardBg, fg: "accentSoft" }, `fetch:${att.sha256}`)];
        lines.push([seg("  "), ...spread(leftHead, rightHead, cardWidth, cardBg)]);
      }
    });
  }

  // Reactions
  if (reactions?.length) {
    const chipLine: Seg[] = [seg("  ")];
    for (const chip of reactions) {
      const style: Style = chip.own
        ? { fg: "accent", ...(theme.rich ? { bg: "surfaceHi" } : { bold: true }) }
        : { fg: "muted", ...(theme.rich ? { bg: "surface" } : {}) };
      chipLine.push(seg(` ${chip.emoji} ${chip.count} `, style, `react:${msg.id}:${chip.emoji}`));
      chipLine.push(seg(" "));
    }
    lines.push(chipLine);
  }

  return lines;
}

function messageCacheKey(
  msg: RoomMessageRecord,
  reactions: readonly ReactionChip[] | undefined,
  cache: RoomCache,
  state: TuiState,
  width: number,
  theme: TuiTheme,
  replyTarget: RoomMessageRecord | undefined,
): string {
  const rx = reactions?.length ? reactions.map((r) => `${r.emoji}:${r.count}:${r.own ? 1 : 0}`).join(",") : "";
  const atts = msg.attachments?.length
    ? msg.attachments
        .map((a) => {
          const held = cache.files[a.sha256]?.held ? 1 : 0;
          const img = state.renderedImages.get(a.sha256);
          const fetching = state.fetchingFiles.has(a.sha256) ? 1 : 0;
          const hidden = state.imageMode === "off" || state.collapsedImages.has(a.sha256) ? 1 : 0;
          return `${a.sha256}:${held}:${img ? `${img.cols}x${img.rows}` : ""}:${fetching}:${hidden}`;
        })
        .join(",")
    : "";
  const replySig = replyTarget ? `${replyTarget.author}:${replyTarget.deleted ? 1 : 0}:${replyTarget.text.slice(0, 48)}` : "";
  return `${width}|${theme.rich ? 1 : 0}|${theme.light ? 1 : 0}|${state.imageMode}|${msg.deleted ? 1 : 0}|${msg.pending ? 1 : 0}|${msg.failed ?? ""}|${msg.author}|${msg.text.length}|${replySig}|${rx}|${atts}`;
}

function buildTranscriptLines(
  state: TuiState,
  cache: RoomCache | undefined,
  width: number,
  theme: TuiTheme,
): { readonly lines: readonly Line[]; readonly anchors: readonly ImageAnchor[] } {
  const spin = spinnerGlyph(state, theme);
  if (state.bootstrapping) {
    return {
      anchors: [],
      lines: [
        EMPTY_LINE,
        [seg("  "), seg(spin, { fg: "accent", bold: true }), seg(" Connecting to daemon and loading rooms…", { fg: "muted" })],
      ],
    };
  }
  if (state.rooms.length === 0) {
    return {
      anchors: [],
      lines: [
        EMPTY_LINE,
        [seg("  Welcome to Meshrooms TUI", { fg: "strong", bold: true })],
        EMPTY_LINE,
        [seg("  No rooms joined on this machine yet.", { fg: "muted" })],
        [seg("  Run ", { fg: "muted" }), seg("/create <title>", { fg: "accent" }), seg(" to start a room,", { fg: "muted" })],
        [seg("  or ", { fg: "muted" }), seg("meshrooms person join <link>", { fg: "accent" }), seg(" to join one.", { fg: "muted" })],
      ],
    };
  }
  if (!cache) {
    const active = activeRoomSummary(state);
    const label = active ? ` Loading #${roomDisplayTitle(active)}…` : " Loading room…";
    return {
      anchors: [],
      lines: [EMPTY_LINE, [seg("  "), seg(spin, { fg: "accent", bold: true }), seg(label, { fg: "muted" })]],
    };
  }

  const cacheKey = `${width}|${theme.rich ? 1 : 0}|${theme.light ? 1 : 0}|${cache.revision}`;
  let cached = cache.cachedTranscript;
  if (!cached || cached.key !== cacheKey) {
    const anchors: ImageAnchor[] = [];
    const timeline = roomTimeline(cache);
    if (timeline.length === 0) {
      const note =
        cache.state === "waiting"
          ? "Waiting for the host to admit this device…"
          : cache.state === "joined"
            ? "No messages yet. Type below to start the conversation."
            : `Room state: ${cache.state}${cache.reason ? ` (${cache.reason})` : ""}`;
      cached = {
        key: cacheKey,
        anchors,
        lines: [EMPTY_LINE, ...wrapPlain(note, Math.max(12, width - 4)).map((r): Line => [seg("  "), seg(r, { fg: "muted" })])],
      };
    } else {
      const lines: Line[] = [];
      const byId = new Map(timeline.map((m) => [m.id, m]));
      for (let i = 0; i < timeline.length; i++) {
        if (i > 0) lines.push(EMPTY_LINE);
        const msg = timeline[i]!;
        const reactions = cache.reactionsByMessage.get(msg.id);
        const replyTarget = msg.replyTo ? byId.get(msg.replyTo) : undefined;
        const msgKey = messageCacheKey(msg, reactions, cache, state, width, theme, replyTarget);
        let entry = cache.messageLines.get(msg.id);
        if (!entry || entry.key !== msgKey) {
          const relAnchors: ImageAnchor[] = [];
          const rendered = renderMessageLines(msg, byId, reactions, cache, state, width, theme, relAnchors, 0);
          entry = { key: msgKey, lines: rendered, relAnchors };
          cache.messageLines.set(msg.id, entry);
        }
        const baseIndex = lines.length;
        for (const a of entry.relAnchors) {
          anchors.push({ ...a, bodyLineIndex: baseIndex + a.bodyLineIndex });
        }
        for (const row of entry.lines) lines.push(row);
      }
      cached = { key: cacheKey, lines, anchors };
    }
    cache.cachedTranscript = cached;
  }

  if (!cache.more) return cached;

  const banner: Line = cache.loadingOlder
    ? [seg("  "), seg(spin, { fg: "accent", bold: true }), seg(" Loading older messages…", { fg: "muted" })]
    : [seg("  "), seg("↑ Scroll up or press Home to load older messages", { fg: "faint" }, "cmd:older")];
  const prefixLines: Line[] = [banner, EMPTY_LINE];
  const shiftedAnchors =
    cached.anchors.length > 0
      ? cached.anchors.map((a) => ({ ...a, bodyLineIndex: a.bodyLineIndex + prefixLines.length }))
      : cached.anchors;
  return { lines: [...prefixLines, ...cached.lines], anchors: shiftedAnchors };
}

function buildHelpPanel(width: number, theme: TuiTheme): Line[] {
  const bg: Style | undefined = theme.rich ? { bg: "surface" } : undefined;
  const inner = Math.max(20, width - 2);
  const rows: readonly [string, string][] = [
    ["Ctrl+K", "Switch room (fuzzy palette)"],
    ["Ctrl+B", "Toggle left room rail (wide screens)"],
    ["Ctrl+N / /needs", "Needs You drawer (cross-room digest)"],
    ["Alt+D / /decisions", "Decisions drawer (vote / open / close)"],
    ["Alt+T / /tasks", "Tasks board drawer (stage / add / del)"],
    ["Alt+M / /members", "Members & agent status drawer"],
    ["Alt+F / /files", "Room files drawer (fetch / open / save)"],
    ["Tab", "Swap focus between drawer & composer"],
    ["Alt+↑ / Alt+↓", "Previous / next room"],
    ["PgUp / PgDn / Home", "Scroll transcript / load older messages"],
    ["Enter / Shift+Enter", "Send message / insert newline"],
    ["@name", "Inline member mention autocomplete"],
    ["Ctrl+V / /attach", "Attach clipboard image or local file"],
    ["z / /images", "Zoom last image / toggle image display"],
    ["r / /react / /delete", "Reply / toggle reaction / retract own"],
    ["a / d / o", "Admit / decline join request / open web"],
    ["/theme auto|dark|light", "Match terminal or paint light/dark"],
    ["Ctrl+D or /exit", "Quit cleanly"],
  ];
  const out: Line[] = [
    [
      seg(" "),
      ...spread(
        [seg(" Meshrooms TUI shortcuts", { ...bg, fg: "accent", bold: true })],
        [seg("Esc / F1 close ", { ...bg, fg: "faint" }, "cmd:help-close")],
        inner,
        bg,
      ),
    ],
  ];
  for (const [key, desc] of rows) {
    const keyCol = key.padEnd(20);
    out.push([
      seg(" "),
      ...fitLine(
        [
          seg(`  ${keyCol}`, { ...bg, fg: "strong", bold: true }),
          seg(truncate(desc, Math.max(8, inner - 23)), { ...bg, fg: "muted" }),
        ],
        inner,
        bg,
      ),
    ]);
  }
  return out;
}

function buildBorderRow(
  corners: readonly [string, string],
  left: Line,
  right: Line,
  width: number,
  borderTone: Tone,
): Line {
  const leftW = lineWidth(left);
  const rightW = lineWidth(right);
  const inner = Math.max(0, width - 2);
  const segs: Seg[] = [seg(corners[0], { fg: borderTone })];
  if (leftW === 0 && rightW === 0) {
    segs.push(seg("─".repeat(inner), { fg: borderTone }));
  } else if (leftW + rightW + 4 <= inner) {
    const fill = inner - leftW - rightW - 2;
    segs.push(seg("─", { fg: borderTone }), ...left, seg("─".repeat(Math.max(1, fill)), { fg: borderTone }), ...right, seg("─", { fg: borderTone }));
  } else if (leftW + 2 <= inner) {
    segs.push(seg("─", { fg: borderTone }), ...left, seg("─".repeat(Math.max(0, inner - leftW - 1)), { fg: borderTone }));
  } else {
    segs.push(seg("─".repeat(inner), { fg: borderTone }));
  }
  segs.push(seg(corners[1], { fg: borderTone }));
  return segs;
}

function buildLightboxView(state: TuiState, width: number, height: number, theme: TuiTheme): BuiltView {
  const lb = state.lightbox!;
  const cache = state.caches.get(lb.roomId);
  const gallery = cache ? roomHeldImages(cache) : [];
  const pos = gallery.findIndex((g) => g.sha256 === lb.sha256);
  const counter = gallery.length > 1 && pos >= 0 ? ` (${pos + 1}/${gallery.length})` : "";
  const rendered = state.lightboxRendered;
  const dims = rendered ? ` · ${rendered.sourceWidth}×${rendered.sourceHeight}` : "";
  const proto = theme.graphics !== "none" ? ` · ${theme.graphics}` : "";
  const headBg: Style | undefined = theme.rich ? { bg: "surfaceHi" } : undefined;

  const right: Seg[] = [
    ...(gallery.length > 1
      ? [
          seg("← prev", { ...headBg, fg: "accentSoft" }, "lightbox:prev"),
          seg("  ", headBg),
          seg("next →", { ...headBg, fg: "accentSoft" }, "lightbox:next"),
          seg("  ", headBg),
        ]
      : []),
    seg("open", { ...headBg, fg: "accentSoft" }, `img:open:${lb.sha256}`),
    seg("  ", headBg),
    seg("Esc close ", { ...headBg, fg: "muted" }, "lightbox:close"),
  ];
  const leftRoom = Math.max(8, width - lineWidth(right) - stringWidth(dims) - stringWidth(proto) - stringWidth(counter) - 6);
  const left: Seg[] = [
    seg(" ▣ ", { ...headBg, fg: "accent" }),
    seg(truncate(lb.name, leftRoom), { ...headBg, fg: "strong", bold: true }),
    seg(`${dims}${proto}${counter}`, { ...headBg, fg: "muted" }),
  ];
  const header = spread(left, right, width, headBg);
  const footer = fitLine(
    [
      seg(
        gallery.length > 1
          ? " ← → prev/next image · o open in OS viewer · Esc close"
          : " o open in OS viewer · Esc close",
        { fg: "faint" },
      ),
    ],
    width,
  );

  const bodyHeight = Math.max(1, height - 3);
  const bodyRows: Line[] = [];
  const pixels: PixelPlacement[] = [];
  if (rendered && theme.color) {
    const imgPadCols = Math.max(2, Math.floor((width - rendered.cols) / 2));
    const topPad = Math.max(0, Math.floor((bodyHeight - rendered.rows) / 2));
    for (let i = 0; i < topPad; i++) bodyRows.push(EMPTY_LINE);
    const startRow = 1 + bodyRows.length;
    const indent = seg(" ".repeat(imgPadCols));
    for (const row of rendered.halfBlockLines) {
      bodyRows.push([indent, ...row]);
    }
    if (rendered.pixel) {
      pixels.push({
        key: `lb:${lb.sha256}:${rendered.cols}x${rendered.rows}`,
        screenRow: startRow,
        screenCol: imgPadCols,
        rows: rendered.rows,
        cols: rendered.cols,
        protocol: rendered.pixel.protocol,
        payload: rendered.pixel.payload,
        kittyImageId: rendered.pixel.kittyImageId,
      });
    }
  } else {
    bodyRows.push(EMPTY_LINE);
    const msg = state.lightboxLoading
      ? `${spinnerGlyph(state, theme)} Rendering high-resolution preview…`
      : "Preview unavailable — press o to open in system viewer.";
    bodyRows.push([seg(`  ${msg}`, { fg: "muted" })]);
  }
  while (bodyRows.length < bodyHeight) bodyRows.push(EMPTY_LINE);
  const rows: Line[] = [header, ...bodyRows.slice(0, bodyHeight), [seg("─".repeat(width), { fg: "faint" })], footer];

  const emptyComp = layoutComposer("", 0, 10);
  return {
    frame: { width, height, rows, cursor: { row: height, col: 1, visible: false }, pixels },
    geometry: {
      width,
      height,
      railWidth: 0,
      mainLeft: 0,
      mainWidth: width,
      transcriptTop: 1,
      transcriptHeight: bodyHeight,
      totalTranscriptLines: bodyHeight,
      maxScrollOffset: 0,
      composerTop: height - 1,
      composerRows: 0,
      composerScroll: 0,
      composerWidth: 10,
      composerLayout: emptyComp,
    },
  };
}

export function buildView(options: {
  readonly state: TuiState;
  readonly composer: ComposerBuffer;
  readonly palette: PaletteState | null;
  readonly width: number;
  readonly height: number;
  readonly theme: TuiTheme;
}): BuiltView {
  const { state, composer, palette, width, height, theme } = options;
  if (state.lightbox) {
    return buildLightboxView(state, width, height, theme);
  }

  const dockDrawer = Boolean(state.drawer && width >= SIDE_PANE_DOCK_MIN_WIDTH);
  const overlayDrawer = Boolean(state.drawer && !dockDrawer);
  const drawerWidth = dockDrawer ? SIDE_PANE_WIDTH : 0;
  // Auto-hide left rail while a right drawer is docked unless terminal is very wide (>= 144 cols).
  const showRail = width >= RAIL_MIN_WIDTH && !state.railHidden && (!dockDrawer || width >= 144);
  const railWidth = showRail ? RAIL_WIDTH : 0;
  const mainLeft = railWidth;
  const mainWidth = Math.max(24, width - railWidth - drawerWidth);

  const headerRow = buildHeader(state, width, showRail, theme);
  const headerLines: Line[] = height >= 16 ? [headerRow, [seg("─".repeat(width), { fg: "faint" })]] : [headerRow];
  const bodyRowsHeight = Math.max(6, height - headerLines.length);
  const activeCache = activeRoomCache(state);
  const joinBanner = activeCache ? buildJoinBanner(activeCache, mainWidth, theme) : [];

  // Composer layout
  const composerWidth = Math.max(6, mainWidth - 6);
  const draft = palette ? palette.query : composer.text;
  const cursorIndex = palette ? [...graphemes(palette.query)].length : composer.cursor;
  const prompt = palette ? palette.prompt : "❯";
  const compLayout = layoutComposer(draft, cursorIndex, composerWidth);
  const maxCompRows = Math.max(1, Math.min(MAX_COMPOSER_ROWS, bodyRowsHeight - 6));
  const visibleCompRows = Math.min(compLayout.rows.length, maxCompRows);
  const compScroll = Math.max(
    0,
    Math.min(compLayout.cursorRow - visibleCompRows + 1, compLayout.rows.length - visibleCompRows),
  );

  const activeSummary = activeRoomSummary(state);
  const canSend = Boolean(activeSummary && activeSummary.state === "joined");
  const placeholder = palette
    ? palette.placeholder
    : !activeSummary
      ? "Type /create <title> or /help…"
      : !canSend
        ? `Room is ${activeSummary.state}…`
        : `Message #${roomDisplayTitle(activeSummary)}…`;

  const composerRows: Line[] = [];
  for (let i = 0; i < visibleCompRows; i++) {
    const rowText = compLayout.rows[compScroll + i] ?? "";
    const first = compScroll + i === 0;
    const content: Seg[] = [seg(first ? `${prompt} ` : "  ", { fg: palette || canSend ? "accent" : "faint", bold: true })];
    if (first && !draft) content.push(seg(truncate(placeholder, Math.max(4, composerWidth - 2)), { fg: "faint" }));
    else content.push(seg(rowText, palette || canSend ? undefined : { fg: "faint" }));
    composerRows.push([
      seg("│ ", { fg: palette ? "accent" : "faint" }),
      ...fitLine(content, mainWidth - 4).map((part) => ({ ...part, hit: "composer" })),
      seg(" │", { fg: palette ? "accent" : "faint" }),
    ]);
  }

  // Composer top border: toast > reply target > staged attachments
  const topLeft: Seg[] = [];
  const topRight: Seg[] = [];
  if (state.toast) {
    const tone: Tone = state.toast.tone === "info" ? "accentSoft" : state.toast.tone;
    topLeft.push(seg(` ${truncate(state.toast.text, Math.max(10, mainWidth - 10))} `, { fg: tone, bold: state.toast.tone === "danger" }));
  } else if (state.replyToId && activeCache) {
    const target = roomTimeline(activeCache).find((m) => m.id === state.replyToId);
    const who = target ? target.author : state.replyToId.slice(0, 8);
    topLeft.push(seg(` replying to ${truncate(who, 24)} `, { fg: "accent" }));
    topRight.push(seg(" Esc cancel ", { fg: "faint" }, "cmd:reply-clear"));
  } else if (state.stagedAttachments.length > 0) {
    const label = state.stagedAttachments.map((a) => truncate(a.name, 16)).join(", ");
    topLeft.push(seg(` 📎 ${truncate(label, Math.max(10, mainWidth - 20))} `, { fg: "accentSoft" }));
    topRight.push(seg(" Esc clear ", { fg: "faint" }, "cmd:attach-clear"));
  }
  const composerTopRow = buildBorderRow(["╭", "╮"], topLeft, topRight, mainWidth, palette ? "accent" : "faint");

  const hintsText = palette
    ? " ↑↓ select · Enter pick · Esc close "
    : " Enter send · Shift+Enter newline · / cmds · Ctrl+K rooms ";
  const composerBottomRow = buildBorderRow(
    ["╰", "╯"],
    [seg(truncate(hintsText, Math.max(8, mainWidth - 6)), { fg: "faint" })],
    [],
    mainWidth,
    palette ? "accent" : "faint",
  );

  // Overlay panel above composer (help, palette, or narrow drawer)
  const composerHeight = composerRows.length + 2;
  const panelBudget = Math.max(0, bodyRowsHeight - joinBanner.length - composerHeight - 2);
  let panelLines: Line[] = [];
  if (state.helpOpen) {
    panelLines = buildHelpPanel(mainWidth, theme).slice(0, Math.max(2, panelBudget));
  } else if (palette) {
    panelLines = buildPalettePanel(palette, mainWidth, Math.max(2, Math.min(12, panelBudget)), theme);
  } else if (overlayDrawer) {
    const overlayHeight = Math.max(6, Math.min(panelBudget, Math.floor(bodyRowsHeight * 0.65)));
    panelLines = renderDrawerPanel({ state, width: mainWidth, height: overlayHeight, docked: false, theme });
  }
  // Transcript area
  const transcriptHeight = Math.max(1, bodyRowsHeight - joinBanner.length - panelLines.length - composerHeight);
  const transcriptWidth = Math.max(16, mainWidth - 2); // 1 gap + 1 scrollbar
  const { lines: allTranscript, anchors } = buildTranscriptLines(state, activeCache, transcriptWidth, theme);
  const maxScrollOffset = Math.max(0, allTranscript.length - transcriptHeight);
  const scrollOffset = activeCache ? Math.max(0, Math.min(activeCache.scrollOffset, maxScrollOffset)) : 0;
  if (activeCache && activeCache.scrollOffset !== scrollOffset) activeCache.scrollOffset = scrollOffset;

  const endLine = Math.max(0, allTranscript.length - scrollOffset);
  const firstLine = Math.max(0, endLine - transcriptHeight);
  const topPadding = Math.max(0, transcriptHeight - (endLine - firstLine));

  // Scrollbar geometry
  const hasScroll = allTranscript.length > transcriptHeight;
  const thumbSize = hasScroll ? Math.max(1, Math.round((transcriptHeight / allTranscript.length) * transcriptHeight)) : 0;
  const thumbTop = hasScroll
    ? Math.round(((maxScrollOffset - scrollOffset) / Math.max(1, maxScrollOffset)) * (transcriptHeight - thumbSize))
    : -1;

  const transcriptRows: Line[] = [];
  for (let row = 0; row < transcriptHeight; row++) {
    const lineIndex = firstLine - topPadding + row;
    const content = lineIndex >= 0 && lineIndex < allTranscript.length ? allTranscript[lineIndex]! : EMPTY_LINE;
    const bar =
      thumbTop >= 0
        ? row >= thumbTop && row < thumbTop + thumbSize
          ? seg("┃", { fg: scrollOffset > 0 ? "accent" : "faint" }, "scroll")
          : seg("│", { fg: "faint" }, "scroll")
        : seg(" ");
    transcriptRows.push([...fitLine(content, transcriptWidth), seg(" "), bar]);
  }

  // Native pixel graphics (Kitty/Sixel) for completely visible inline images
  const pixels: PixelPlacement[] = [];
  const modalBlockingPixels = state.helpOpen || Boolean(palette) || overlayDrawer;
  const transcriptTop = headerLines.length + joinBanner.length;
  if (!modalBlockingPixels && (theme.graphics === "kitty" || theme.graphics === "sixel")) {
    const bodyFirstLine = firstLine - topPadding;
    for (const anchor of anchors) {
      const rendered = state.renderedImages.get(anchor.sha256);
      if (!rendered?.pixel) continue;
      const screenRow = transcriptTop + (anchor.bodyLineIndex - bodyFirstLine);
      if (screenRow >= transcriptTop && screenRow + anchor.rows <= transcriptTop + transcriptHeight) {
        pixels.push({
          key: `img:${anchor.sha256}:${rendered.cols}x${rendered.rows}`,
          screenRow,
          screenCol: mainLeft + 2,
          rows: anchor.rows,
          cols: anchor.cols,
          protocol: rendered.pixel.protocol,
          payload: rendered.pixel.payload,
          kittyImageId: rendered.pixel.kittyImageId,
        });
      }
    }
  }

  const mainBodyRows: Line[] = [
    ...joinBanner,
    ...transcriptRows,
    ...panelLines,
    composerTopRow,
    ...composerRows,
    composerBottomRow,
  ];

  // Combine header + optional rail + main pane + optional docked right drawer
  const finalRows: Line[] = [...headerLines];
  const railRows = showRail ? buildRailLines(state, bodyRowsHeight, theme) : null;
  const drawerRows = dockDrawer
    ? renderDrawerPanel({ state, width: drawerWidth, height: bodyRowsHeight, docked: true, theme })
    : null;
  for (let r = 0; r < bodyRowsHeight; r++) {
    const row: Seg[] = [];
    if (railRows) row.push(...(railRows[r] ?? fitLine([], railWidth)));
    row.push(...fitLine(mainBodyRows[r] ?? EMPTY_LINE, mainWidth));
    if (drawerRows) row.push(...(drawerRows[r] ?? fitLine([], drawerWidth)));
    finalRows.push(row);
  }

  const composerTop = headerLines.length + joinBanner.length + transcriptRows.length + panelLines.length;
  const cursorRow = composerTop + 1 + Math.max(0, compLayout.cursorRow - compScroll) + 1;
  const cursorCol = mainLeft + 4 + compLayout.cursorColumn + 1;

  return {
    frame: {
      width,
      height,
      rows: finalRows,
      cursor: {
        row: Math.min(height, cursorRow),
        col: Math.min(width - 1, cursorCol),
        visible: !state.helpOpen && !(state.drawer && state.drawerFocus),
      },
      pixels,
    },
    geometry: {
      width,
      height,
      railWidth,
      mainLeft,
      mainWidth,
      transcriptTop,
      transcriptHeight,
      totalTranscriptLines: allTranscript.length,
      maxScrollOffset,
      composerTop,
      composerRows: composerRows.length,
      composerScroll: compScroll,
      composerWidth,
      composerLayout: compLayout,
    },
  };
}
