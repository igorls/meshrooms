/**
 * Phase 2 Drawer renderers and item accessors:
 * - Needs You (cross-room DigestItem jump list)
 * - Decisions (open/closed polls, tallies, agent advice, interactive voting)
 * - Tasks (board grouped by todo / doing / review / done)
 * - Members (humans + agents with operators, online dots, status notes, join requests)
 * - Files (room attachments with held/remote state, fetch/open/zoom/save actions)
 */

import type { Decision } from "../../src/browser/decisions";
import type { Task, TaskStatus } from "../../src/collab";
import {
  activeRoomCache,
  allNeedsEntries,
  roomFilesList,
  type DrawerKind,
  type NeedsEntry,
  type RoomCache,
  type RoomFileEntry,
  type TuiState,
} from "./state";
import { EMPTY_LINE, fitLine, seg, spread, truncate, wrapPlain, type Line, type Seg } from "./term/line";
import type { Style, Tone, TuiTheme } from "./term/theme";

export const SIDE_PANE_WIDTH = 42;
export const SIDE_PANE_DOCK_MIN_WIDTH = 120;

const TASK_STATUS_ORDER: readonly TaskStatus[] = ["doing", "review", "todo", "done"];
const TASK_BADGE: Record<TaskStatus, { readonly glyph: string; readonly label: string; readonly tone: Tone }> = {
  todo: { glyph: "○", label: "todo", tone: "muted" },
  doing: { glyph: "◐", label: "doing", tone: "warning" },
  review: { glyph: "◈", label: "review", tone: "accent" },
  done: { glyph: "●", label: "done", tone: "success" },
};

export function nextTaskStatus(status: TaskStatus): TaskStatus {
  const order: readonly TaskStatus[] = ["todo", "doing", "review", "done"];
  return order[(order.indexOf(status) + 1) % order.length] ?? "todo";
}

export function orderedDecisions(cache: RoomCache | undefined): Decision[] {
  if (!cache) return [];
  return [...cache.decisions].sort((a, b) => {
    if (a.state === "open" && b.state !== "open") return -1;
    if (a.state !== "open" && b.state === "open") return 1;
    return b.updatedAt - a.updatedAt;
  });
}

export function orderedTasks(cache: RoomCache | undefined): Task[] {
  if (!cache) return [];
  const rank = (status: TaskStatus): number => TASK_STATUS_ORDER.indexOf(status);
  return [...cache.tasks].sort((a, b) => rank(a.status) - rank(b.status) || b.revision - a.revision);
}

export function drawerItemCount(state: TuiState): number {
  const cache = activeRoomCache(state);
  switch (state.drawer) {
    case "needs":
      return allNeedsEntries(state).length;
    case "decisions":
      return orderedDecisions(cache).length;
    case "tasks":
      return orderedTasks(cache).length;
    case "members":
      return (cache?.waiting.length ?? 0) + (cache?.members.length ?? 0);
    case "files":
      return cache ? roomFilesList(cache).length : 0;
    default:
      return 0;
  }
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function drawerHeaderTitle(state: TuiState): { readonly title: string; readonly hints: string } {
  const cache = activeRoomCache(state);
  switch (state.drawer) {
    case "needs": {
      const count = allNeedsEntries(state).length;
      return { title: `NEEDS YOU (${count})`, hints: "↑↓ pick · Enter jump · Tab chat · Esc" };
    }
    case "decisions": {
      const list = orderedDecisions(cache);
      const open = list.filter((d) => d.state === "open").length;
      return { title: `DECISIONS (${open} open)`, hints: "↑↓ list · 1-9 vote · c close · /decide" };
    }
    case "tasks": {
      const list = orderedTasks(cache);
      return { title: `TASKS (${list.length})`, hints: "↑↓ list · Space stage · x del · /task" };
    }
    case "members": {
      const total = cache?.members.length ?? 0;
      const online = cache?.members.filter((m) => m.online).length ?? 0;
      return { title: `MEMBERS (${online}/${total})`, hints: "a admit · d decline · Enter @mention" };
    }
    case "files": {
      const list = cache ? roomFilesList(cache) : [];
      return { title: `FILES (${list.length})`, hints: "Enter open · z zoom · f fetch · s save" };
    }
    default:
      return { title: "", hints: "" };
  }
}

function renderNeedsBody(entries: readonly NeedsEntry[], selected: number, inner: number, theme: TuiTheme): Line[] {
  if (entries.length === 0) {
    return [EMPTY_LINE, [seg("  Nothing needs your attention right now.", { fg: "muted" })]];
  }
  const rows: Line[] = [];
  const activeBg: Style | undefined = theme.rich ? { bg: "surfaceHi" } : { inverse: true };
  entries.forEach((entry, index) => {
    const isSel = index === selected;
    const hit = `drawer:pick:${index}`;
    const fill = isSel ? activeBg : undefined;
    const item = entry.item;
    let badge = "msg";
    let badgeTone: Tone = "accent";
    let title = "";
    let detail = "";
    if (item.kind === "message") {
      badge = item.how === "needs-human" ? "needs-you" : item.how;
      badgeTone = item.how === "needs-human" ? "warning" : "accent";
      title = `${item.name} in #${entry.roomTitle}`;
      detail = item.excerpt ?? "";
    } else if (item.kind === "decision") {
      badge = "vote";
      badgeTone = "warning";
      title = item.question;
      detail = `#${entry.roomTitle}`;
    } else {
      badge = "task";
      badgeTone = "success";
      title = item.title;
      detail = `${item.name} · #${entry.roomTitle}`;
    }
    rows.push(
      spread(
        [
          seg(isSel ? " ▸ " : "   ", { ...fill, fg: "accent", bold: isSel }, hit),
          seg(truncate(title, Math.max(8, inner - badge.length - 6)), { ...fill, fg: isSel ? "strong" : "text", bold: isSel }, hit),
        ],
        [seg(`[${badge}] `, { ...fill, fg: badgeTone, bold: isSel }, hit)],
        inner,
        fill,
      ),
    );
    if (detail) {
      rows.push(
        fitLine(
          [seg(`   ${truncate(detail, Math.max(8, inner - 4))}`, { ...fill, fg: "muted" }, hit)],
          inner,
          fill,
        ),
      );
    }
    rows.push(EMPTY_LINE);
  });
  return rows;
}

function renderDecisionsBody(
  decisions: readonly Decision[],
  cache: RoomCache | undefined,
  state: TuiState,
  inner: number,
  theme: TuiTheme,
): Line[] {
  if (decisions.length === 0) {
    return [
      EMPTY_LINE,
      [seg("  No decisions in this room yet.", { fg: "muted" })],
      EMPTY_LINE,
      [seg("  Open one with:", { fg: "faint" })],
      [seg("  /decide Question | Opt A | Opt B", { fg: "accentSoft" })],
    ];
  }
  const activeBg: Style | undefined = theme.rich ? { bg: "surfaceHi" } : { inverse: true };
  const cardBg: Style | undefined = theme.rich ? { bg: "surface" } : undefined;
  const memberName = (id: string): string => cache?.members.find((m) => m.id === id)?.name ?? id.slice(0, 8);
  const selfId = cache?.memberId ?? null;

  const rows: Line[] = [];
  const safeSel = Math.max(0, Math.min(state.drawerSelected, decisions.length - 1));

  // Compact list selector at top when multiple decisions exist
  if (decisions.length > 1) {
    decisions.forEach((dec, idx) => {
      const isSel = idx === safeSel;
      const hit = `drawer:select:${idx}`;
      const fill = isSel ? activeBg : undefined;
      const tag = dec.state === "open" ? "open" : dec.state;
      const tagTone: Tone = dec.state === "open" ? "warning" : "muted";
      rows.push(
        spread(
          [
            seg(isSel ? " ▸ " : "   ", { ...fill, fg: "accent", bold: isSel }, hit),
            seg(truncate(dec.question, Math.max(8, inner - tag.length - 7)), { ...fill, fg: isSel ? "strong" : "text", bold: isSel }, hit),
          ],
          [seg(`${tag} `, { ...fill, fg: tagTone }, hit)],
          inner,
          fill,
        ),
      );
    });
    rows.push([seg("─".repeat(inner), { fg: "faint" })]);
  }

  // Focused decision detail
  const dec = decisions[safeSel]!;
  for (const line of wrapPlain(dec.question, Math.max(12, inner - 2))) {
    rows.push([seg(` ${line}`, { fg: "strong", bold: true })]);
  }
  const meta = `${dec.state}${dec.multiSelect ? " · multi" : ""} · ${dec.tally.voters}/${dec.tally.people} voted`;
  rows.push([seg(` ${meta}`, { fg: dec.state === "open" ? "warning" : "muted" })]);
  if (dec.context.trim()) {
    rows.push(EMPTY_LINE);
    for (const line of wrapPlain(dec.context.trim(), Math.max(12, inner - 2)).slice(0, 4)) {
      rows.push([seg(` ${line}`, { fg: "muted" })]);
    }
  }
  rows.push(EMPTY_LINE);

  // Own current vote
  const ownVote = selfId ? dec.votes.find((v) => v.memberId === selfId) : undefined;
  const ownOptionIds = new Set<string>(
    ownVote?.optionIds?.length ? ownVote.optionIds : ownVote?.optionId ? [ownVote.optionId] : [],
  );

  dec.options.forEach((opt, idx) => {
    const votes = dec.tally.tally[opt.id] ?? 0;
    const isVoted = ownOptionIds.has(opt.id);
    const isStaged = dec.multiSelect && state.decisionMultiPicks.has(opt.id);
    const isWinner = dec.state === "closed" && dec.outcome?.optionIds.includes(opt.id);
    const hit = `drawer:vote:${dec.id}:${opt.id}`;
    const fill = isVoted || isStaged ? activeBg : cardBg;
    const mark = dec.multiSelect ? (isStaged || isVoted ? "[x] " : "[ ] ") : isVoted ? "● " : "○ ";
    const labelText = `${idx + 1}. ${mark}${opt.label}`;
    const rightText = `${votes}${isWinner ? " ★" : ""} `;
    rows.push(
      spread(
        [seg(` ${truncate(labelText, Math.max(8, inner - rightText.length - 3))}`, { ...fill, fg: isVoted || isWinner ? "strong" : "text", bold: isVoted || isWinner }, hit)],
        [seg(rightText, { ...fill, fg: isWinner ? "success" : votes > 0 ? "accent" : "faint", bold: isWinner }, hit)],
        inner,
        fill,
      ),
    );
  });

  if (dec.state === "open" && dec.multiSelect && state.decisionMultiPicks.size > 0) {
    rows.push(EMPTY_LINE);
    rows.push([seg("  [Enter] Submit selected votes", { fg: "success", bold: true }, `drawer:vote-submit:${dec.id}`)]);
  }

  // Agent advice / voter comments
  const comments = dec.votes.filter((v) => v.comment.trim().length > 0);
  if (comments.length > 0) {
    rows.push(EMPTY_LINE);
    rows.push([seg(" COMMENTS & ADVICE", { fg: "faint", bold: true })]);
    for (const v of comments.slice(-6)) {
      const roleTag = v.counts ? "" : " (advice)";
      const optLabel = v.optionId ? dec.options.find((o) => o.id === v.optionId)?.label : undefined;
      rows.push([
        seg(` ${memberName(v.memberId)}`, { fg: v.counts ? "user" : "agent", bold: true }),
        seg(`${roleTag}${optLabel ? ` → ${truncate(optLabel, 14)}` : ""}`, { fg: "faint" }),
      ]);
      for (const line of wrapPlain(v.comment.trim(), Math.max(12, inner - 3)).slice(0, 3)) {
        rows.push([seg(`  ${line}`, { fg: "muted" })]);
      }
    }
  }

  if (dec.state === "open") {
    rows.push(EMPTY_LINE);
    rows.push([
      seg("  [c] Close", { fg: "warning" }, `drawer:dec-close:${dec.id}`),
      seg("   "),
      seg("[w] Withdraw", { fg: "danger" }, `drawer:dec-withdraw:${dec.id}`),
    ]);
  }

  return rows;
}

function renderTasksBody(
  tasks: readonly Task[],
  cache: RoomCache | undefined,
  selected: number,
  inner: number,
  theme: TuiTheme,
): Line[] {
  if (tasks.length === 0) {
    return [
      EMPTY_LINE,
      [seg("  No tasks on the board yet.", { fg: "muted" })],
      EMPTY_LINE,
      [seg("  Add one with: /task <title>", { fg: "accentSoft" })],
    ];
  }
  const activeBg: Style | undefined = theme.rich ? { bg: "surfaceHi" } : { inverse: true };
  const memberName = (id: string | undefined): string =>
    id ? (cache?.members.find((m) => m.id === id)?.name ?? id.slice(0, 6)) : "";
  const rows: Line[] = [];
  let lastStatus: TaskStatus | null = null;

  tasks.forEach((task, idx) => {
    if (task.status !== lastStatus) {
      if (lastStatus !== null) rows.push(EMPTY_LINE);
      lastStatus = task.status;
      const badge = TASK_BADGE[task.status];
      rows.push([seg(` ${badge.glyph} ${badge.label.toUpperCase()}`, { fg: badge.tone, bold: true })]);
    }
    const isSel = idx === selected;
    const hit = `drawer:task:${idx}`;
    const fill = isSel ? activeBg : undefined;
    const who = memberName(task.assigneeId);
    const meta = [who ? `@${who}` : "", task.topicTag ? `#${task.topicTag}` : ""].filter(Boolean).join(" ");
    const badge = TASK_BADGE[task.status];
    rows.push(
      spread(
        [
          seg(isSel ? " ▸ " : "   ", { ...fill, fg: "accent", bold: isSel }, hit),
          seg(`${badge.glyph} `, { ...fill, fg: badge.tone }, hit),
          seg(truncate(task.title, Math.max(8, inner - meta.length - 8)), { ...fill, fg: isSel ? "strong" : "text", bold: isSel }, hit),
        ],
        meta ? [seg(`${truncate(meta, 14)} `, { ...fill, fg: "muted" }, hit)] : [],
        inner,
        fill,
      ),
    );
    if (isSel && (task.notes.trim() || task.issue)) {
      if (task.issue) rows.push(fitLine([seg(`     issue: ${truncate(task.issue, inner - 12)}`, { ...fill, fg: "accentSoft" }, hit)], inner, fill));
      if (task.notes.trim()) {
        for (const line of wrapPlain(task.notes.trim(), Math.max(10, inner - 6)).slice(0, 2)) {
          rows.push(fitLine([seg(`     ${line}`, { ...fill, fg: "muted" }, hit)], inner, fill));
        }
      }
    }
  });
  return rows;
}

function renderMembersBody(cache: RoomCache | undefined, selected: number, inner: number, theme: TuiTheme): Line[] {
  if (!cache) return [EMPTY_LINE, [seg("  No room loaded.", { fg: "muted" })]];
  const activeBg: Style | undefined = theme.rich ? { bg: "surfaceHi" } : { inverse: true };
  const rows: Line[] = [];
  let rowIndex = 0;

  if (cache.waiting.length > 0) {
    rows.push([seg(` WAITING TO JOIN (${cache.waiting.length})`, { fg: "warning", bold: true })]);
    for (const req of cache.waiting) {
      const isSel = rowIndex === selected;
      const fill = isSel ? activeBg : undefined;
      rows.push(
        spread(
          [
            seg(isSel ? " ▸ " : "   ", { ...fill, fg: "warning" }),
            seg(truncate(`${req.name}${req.everything ? " (gets earlier messages)" : ""}`, Math.max(8, inner - 20)), { ...fill, fg: "strong", bold: isSel }),
          ],
          [
            seg("[a]", { ...fill, fg: "success", bold: true }, `admit:${req.id}`),
            seg(" ", fill),
            seg("[d] ", { ...fill, fg: "danger" }, `decline:${req.id}`),
          ],
          inner,
          fill,
        ),
      );
      rowIndex += 1;
    }
    rows.push(EMPTY_LINE);
  }

  const humans = cache.members.filter((m) => m.role === "human");
  const agents = cache.members.filter((m) => m.role === "agent");
  const nameOf = (id: string | undefined): string =>
    id ? (cache.members.find((m) => m.id === id)?.name ?? "") : "";

  if (humans.length > 0) {
    rows.push([seg(` PEOPLE (${humans.length})`, { fg: "faint", bold: true })]);
    for (const m of humans) {
      const isSel = rowIndex === selected;
      const hit = `drawer:member:${m.name}`;
      const fill = isSel ? activeBg : undefined;
      const roleNote = m.id === cache.ownerId ? "host" : m.self ? "you" : "";
      rows.push(
        spread(
          [
            seg(isSel ? " ▸ " : "   ", { ...fill, fg: "accent" }, hit),
            seg("● ", { ...fill, fg: m.online ? "success" : "faint" }, hit),
            seg(truncate(m.name, Math.max(8, inner - 12)), { ...fill, fg: m.self ? "user" : isSel ? "strong" : "text", bold: isSel || m.self }, hit),
          ],
          roleNote ? [seg(`${roleNote} `, { ...fill, fg: "muted" }, hit)] : [],
          inner,
          fill,
        ),
      );
      rowIndex += 1;
    }
    rows.push(EMPTY_LINE);
  }

  if (agents.length > 0) {
    rows.push([seg(` AGENTS (${agents.length})`, { fg: "faint", bold: true })]);
    for (const m of agents) {
      const isSel = rowIndex === selected;
      const hit = `drawer:member:${m.name}`;
      const fill = isSel ? activeBg : undefined;
      const op = nameOf(m.operatorId);
      const extra = cache.memberNotes.get(m.id);
      rows.push(
        spread(
          [
            seg(isSel ? " ▸ " : "   ", { ...fill, fg: "accent" }, hit),
            seg("● ", { ...fill, fg: m.online ? "success" : "faint" }, hit),
            seg(truncate(m.name, Math.max(8, inner - 14)), { ...fill, fg: "agent", bold: isSel }, hit),
          ],
          op ? [seg(`· ${truncate(op, 12)} `, { ...fill, fg: "faint" }, hit)] : [],
          inner,
          fill,
        ),
      );
      const sub = [extra?.harness, extra?.model, extra?.note].filter(Boolean).join(" · ");
      if (sub) {
        rows.push(fitLine([seg(`     ${truncate(sub, Math.max(8, inner - 6))}`, { ...fill, fg: "muted" }, hit)], inner, fill));
      }
      rowIndex += 1;
    }
  }
  return rows;
}

function renderFilesBody(files: readonly RoomFileEntry[], selected: number, inner: number, theme: TuiTheme): Line[] {
  if (files.length === 0) {
    return [EMPTY_LINE, [seg("  No files shared in this room yet.", { fg: "muted" })]];
  }
  const activeBg: Style | undefined = theme.rich ? { bg: "surfaceHi" } : { inverse: true };
  const rows: Line[] = [];
  files.forEach((f, idx) => {
    const isSel = idx === selected;
    const hit = `drawer:file:${idx}`;
    const fill = isSel ? activeBg : undefined;
    const icon = f.isImage ? "▣ " : "▪ ";
    const stateTag = f.held ? "held" : "remote";
    rows.push(
      spread(
        [
          seg(isSel ? " ▸ " : "   ", { ...fill, fg: "accent" }, hit),
          seg(icon, { ...fill, fg: f.isImage ? "accent" : "muted" }, hit),
          seg(truncate(f.name, Math.max(8, inner - 14)), { ...fill, fg: isSel ? "strong" : "text", bold: isSel }, hit),
        ],
        [seg(`${stateTag} `, { ...fill, fg: f.held ? "success" : "warning" }, hit)],
        inner,
        fill,
      ),
    );
    const meta = `     ${formatBytes(f.size)} · ${f.author}`;
    rows.push(
      spread(
        [seg(truncate(meta, Math.max(8, inner - 16)), { ...fill, fg: "faint" }, hit)],
        f.held
          ? [
              ...(f.isImage ? [seg("zoom ", { ...fill, fg: "accentSoft" }, `img:zoom:${f.sha256}`)] : []),
              seg("open ", { ...fill, fg: "accentSoft" }, `file:open:${f.sha256}`),
              seg("save ", { ...fill, fg: "accentSoft" }, `file:save:${f.sha256}`),
            ]
          : [seg("fetch ", { ...fill, fg: "accentSoft" }, `fetch:${f.sha256}`)],
        inner,
        fill,
      ),
    );
  });
  return rows;
}

/** Render the active Phase 2 drawer with a left divider (when docked) or full width (when overlay). */
export function renderDrawerPanel(options: {
  readonly state: TuiState;
  readonly width: number;
  readonly height: number;
  readonly docked: boolean;
  readonly theme: TuiTheme;
}): Line[] {
  const { state, width, height, docked, theme } = options;
  if (!state.drawer || height <= 0) return [];
  const inner = Math.max(16, docked ? width - 1 : width - 2);
  const headBg: Style | undefined = theme.rich ? { bg: state.drawerFocus ? "surfaceHi" : "surface" } : undefined;
  const { title, hints } = drawerHeaderTitle(state);

  const tabs: readonly { readonly kind: DrawerKind; readonly label: string }[] = [
    { kind: "needs", label: "Needs" },
    { kind: "decisions", label: "Dec" },
    { kind: "tasks", label: "Tasks" },
    { kind: "members", label: "Mbr" },
    { kind: "files", label: "Files" },
  ];

  const headerLine = spread(
    [seg(` ${title}`, { ...headBg, fg: "accent", bold: true })],
    [seg(" [Esc] ", { ...headBg, fg: "muted" }, "drawer:close")],
    inner,
    headBg,
  );
  const tabSegs: Seg[] = [seg(" ")];
  tabs.forEach((t, i) => {
    if (i > 0) tabSegs.push(seg(" "));
    const active = state.drawer === t.kind;
    tabSegs.push(
      seg(
        active ? `[${t.label}]` : t.label,
        active ? { fg: "strong", bold: true, ...(theme.rich ? { bg: "surfaceHi" } : {}) } : { fg: "muted" },
        `drawer:tab:${t.kind}`,
      ),
    );
  });
  const tabLine = fitLine(tabSegs, inner);
  const ruleLine: Line = [seg("─".repeat(inner), { fg: "faint" })];
  const footerLine = fitLine([seg(` ${truncate(hints, Math.max(8, inner - 2))}`, { fg: "faint" })], inner);

  const cache = activeRoomCache(state);
  let body: Line[];
  switch (state.drawer) {
    case "needs":
      body = renderNeedsBody(allNeedsEntries(state), state.drawerSelected, inner, theme);
      break;
    case "decisions":
      body = renderDecisionsBody(orderedDecisions(cache), cache, state, inner, theme);
      break;
    case "tasks":
      body = renderTasksBody(orderedTasks(cache), cache, state.drawerSelected, inner, theme);
      break;
    case "members":
      body = renderMembersBody(cache, state.drawerSelected, inner, theme);
      break;
    case "files":
      body = renderFilesBody(cache ? roomFilesList(cache) : [], state.drawerSelected, inner, theme);
      break;
    default:
      body = [];
  }

  const bodyBudget = Math.max(1, height - 5);
  const clippedBody = body.slice(0, bodyBudget);
  while (clippedBody.length < bodyBudget) clippedBody.push(EMPTY_LINE);

  const rawRows: Line[] = [headerLine, tabLine, ruleLine, ...clippedBody, ruleLine, footerLine].slice(0, height);
  const dividerTone: Tone = state.drawerFocus ? "accent" : "faint";

  if (docked) {
    return rawRows.map((row) => [seg("│", { fg: dividerTone }), ...fitLine(row, inner)]);
  }
  return rawRows.map((row) => [seg(" "), ...fitLine(row, inner), seg(" ")]);
}
