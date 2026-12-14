import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input, output } from '@angular/core';
import { mentionSegments, type TaskStatus } from '@domain/collab';
import { repoRef, safeHref, type Block, type Inline, type RepoRef, type TableAlign } from '@domain/markdown';
import type { Participant } from '@domain/room';
import { Formula } from './formula';
import { Check } from '../check/check';
import { Icon } from '../icon/icon';
import type { IconName } from '../icon/icons';
import { Tooltip } from '../tooltip/tooltip';

export interface HighlightSpan {
  readonly text: string;
  readonly marked: boolean;
}

export interface MarkdownTaskRef {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
}

export type MarkdownTaskStatusLabels = Readonly<Record<TaskStatus, string>>;

const DEFAULT_TASK_STATUS_LABELS: MarkdownTaskStatusLabels = {
  todo: 'To do',
  doing: 'In progress',
  review: 'In review',
  done: 'Done',
};

const TASK_REF_RE =
  /(?<![\p{L}\p{N}_/:-])task:([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)(?![\p{L}\p{N}_-])/giu;

interface TaskRenderContext {
  readonly byId: ReadonlyMap<string, MarkdownTaskRef>;
  readonly byPrefix: ReadonlyMap<string, MarkdownTaskRef | null>;
  readonly statusLabels: MarkdownTaskStatusLabels;
}

const TASK_PREFIX_RE = /task:/i;
const EMPTY_PARTICIPANTS: readonly Pick<Participant, 'id' | 'name' | 'role'>[] = [];

const taskContextCache = new WeakMap<
  readonly MarkdownTaskRef[],
  WeakMap<MarkdownTaskStatusLabels, TaskRenderContext>
>();

interface BlockHints {
  hasMention: boolean;
  hasTaskRef: boolean;
}

function scanInlinesForHints(nodes: readonly Inline[], out: BlockHints): void {
  for (const node of nodes) {
    if (out.hasMention && out.hasTaskRef) return;
    switch (node.type) {
      case 'text':
        if (!out.hasMention && node.text.includes('@')) out.hasMention = true;
        if (!out.hasTaskRef && TASK_PREFIX_RE.test(node.text)) out.hasTaskRef = true;
        break;
      case 'strong':
      case 'em':
      case 'link':
        scanInlinesForHints(node.children, out);
        break;
      case 'formula':
      case 'code':
      case 'br':
        break;
    }
  }
}

function scanBlocksForHints(blocks: readonly Block[], out: BlockHints): void {
  for (const block of blocks) {
    if (out.hasMention && out.hasTaskRef) return;
    switch (block.type) {
      case 'paragraph':
      case 'heading':
        scanInlinesForHints(block.children, out);
        break;
      case 'quote':
        scanBlocksForHints(block.children, out);
        break;
      case 'list':
        for (const item of block.items) {
          scanBlocksForHints(item, out);
          if (out.hasMention && out.hasTaskRef) return;
        }
        break;
      case 'table':
        for (const cell of block.header) {
          scanInlinesForHints(cell, out);
          if (out.hasMention && out.hasTaskRef) return;
        }
        for (const row of block.rows) {
          for (const cell of row) {
            scanInlinesForHints(cell, out);
            if (out.hasMention && out.hasTaskRef) return;
          }
        }
        break;
      case 'code':
      case 'rule':
        break;
    }
  }
}

function getCachedTaskContext(
  tasks: readonly MarkdownTaskRef[],
  statusLabels: MarkdownTaskStatusLabels
): TaskRenderContext | null {
  if (tasks.length === 0) return null;
  let byLabels = taskContextCache.get(tasks);
  if (!byLabels) {
    byLabels = new WeakMap();
    taskContextCache.set(tasks, byLabels);
  }
  const cached = byLabels.get(statusLabels);
  if (cached) return cached;
  const built = buildTaskContext(tasks, statusLabels);
  if (built) byLabels.set(statusLabels, built);
  return built;
}

function buildTaskContext(
  tasks: readonly MarkdownTaskRef[],
  statusLabels: MarkdownTaskStatusLabels
): TaskRenderContext | null {
  if (tasks.length === 0) return null;
  const byId = new Map<string, MarkdownTaskRef>();
  const byPrefix = new Map<string, MarkdownTaskRef | null>();
  for (const task of tasks) {
    const idLower = task.id.toLowerCase();
    byId.set(idLower, task);
    if (idLower.length >= 8) {
      const prefix = idLower.slice(0, 8);
      byPrefix.set(prefix, byPrefix.has(prefix) ? null : task);
    }
  }
  return { byId, byPrefix, statusLabels };
}

function resolveTaskRef(ctx: TaskRenderContext, ref: string): MarkdownTaskRef | undefined {
  const lower = ref.toLowerCase();
  const exact = ctx.byId.get(lower);
  if (exact) return exact;
  if (lower.length === 8) {
    return ctx.byPrefix.get(lower) ?? undefined;
  }
  return undefined;
}

export type RenderInline =
  | { readonly type: 'formula'; readonly plain: ''; readonly text: string; readonly display: boolean }
  | { readonly type: 'text'; readonly plain: string }
  | { readonly type: 'mark'; readonly plain: ''; readonly text: string }
  | {
      readonly type: 'mention';
      readonly plain: '';
      readonly text: string;
      readonly you: boolean;
      readonly spans?: readonly HighlightSpan[];
    }
  | {
      readonly type: 'task-ref';
      readonly plain: '';
      readonly taskId: string;
      readonly title: string;
      readonly status: TaskStatus;
      readonly statusLabel: string;
      readonly spans?: readonly HighlightSpan[];
    }
  | { readonly type: 'strong' | 'em'; readonly plain: ''; readonly children: readonly RenderInline[] }
  | {
      readonly type: 'code';
      readonly plain: '';
      readonly text: string;
      readonly spans?: readonly HighlightSpan[];
    }
  | { readonly type: 'br'; readonly plain: '' }
  | {
      readonly type: 'link';
      readonly plain: '';
      readonly href: string;
      readonly refKind?: RepoRef['kind'];
      readonly refIcon?: IconName;
      readonly bareLabel?: string;
      readonly bareSpans?: readonly HighlightSpan[];
      readonly children: readonly RenderInline[];
    };

export interface RenderTableCell {
  readonly alignClass: string;
  readonly nodes: readonly RenderInline[];
}

export interface RenderListItem {
  readonly leadInline: readonly RenderInline[] | null;
  readonly restBlocks: readonly RenderBlock[];
  /** A checklist item (`- [ ]` or `- [x]`): whether it is done. */
  readonly task?: 'open' | 'done';
}

export type RenderBlock =
  | { readonly type: 'paragraph'; readonly children: readonly RenderInline[] }
  | { readonly type: 'heading'; readonly level: number; readonly children: readonly RenderInline[] }
  | {
      readonly type: 'code';
      readonly lang?: string;
      readonly text: string;
      readonly spans?: readonly HighlightSpan[];
    }
  | { readonly type: 'quote'; readonly children: readonly RenderBlock[] }
  | { readonly type: 'rule' }
  | { readonly type: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly RenderListItem[] }
  | { readonly type: 'table'; readonly header: readonly RenderTableCell[]; readonly rows: readonly (readonly RenderTableCell[])[] };

const REF_ICONS: Record<RepoRef['kind'], IconName> = {
  pull: 'ref-pull',
  issue: 'ref-issue',
  commit: 'ref-commit',
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHighlightPattern(query: string): RegExp | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  return new RegExp(escapeRegExp(trimmed), 'gi');
}

function splitWithPattern(text: string, pattern: RegExp | null): readonly HighlightSpan[] | null {
  if (!text || !pattern) return null;
  pattern.lastIndex = 0;
  let match = pattern.exec(text);
  if (!match) return null;
  const spans: HighlightSpan[] = [];
  let cursor = 0;
  while (match) {
    const start = match.index;
    const hit = match[0];
    if (!hit) break;
    if (start > cursor) {
      spans.push({ text: text.slice(cursor, start), marked: false });
    }
    spans.push({ text: hit, marked: true });
    cursor = start + hit.length;
    match = pattern.exec(text);
  }
  if (cursor < text.length) {
    spans.push({ text: text.slice(cursor), marked: false });
  }
  return spans;
}

export function splitHighlightSpans(text: string, query: string): readonly HighlightSpan[] {
  const spans = splitWithPattern(text, buildHighlightPattern(query));
  return spans ?? [{ text, marked: false }];
}

/** A checklist item's box (`[ ] ` or `[x] ` before its text), and its text without it. */
function taskOf(children: readonly Inline[]): { state: 'open' | 'done'; children: Inline[] } | undefined {
  const first = children.at(0), rest = children.slice(1);
  if (first?.type !== 'text') return undefined;
  const box = /^\[([ xX])\][ \t]+/.exec(first.text);
  if (!box) return undefined;
  const text = first.text.slice(box[0].length);
  return { state: box[1] === ' ' ? 'open' : 'done', children: text ? [{ type: 'text', text }, ...rest] : rest };
}

function alignClassOf(align: TableAlign): string {
  if (align === 'left') return 'md-align-left';
  if (align === 'center') return 'md-align-center';
  if (align === 'right') return 'md-align-right';
  return '';
}

function pushHighlightedText(out: RenderInline[], text: string, highlight: RegExp | null): void {
  if (!text) return;
  const spans = splitWithPattern(text, highlight);
  if (!spans) {
    out.push({ type: 'text', plain: text });
    return;
  }
  for (const span of spans) {
    if (span.marked) {
      out.push({ type: 'mark', plain: '', text: span.text });
    } else {
      out.push({ type: 'text', plain: span.text });
    }
  }
}

function pushSplitTaskRefs(
  out: RenderInline[],
  text: string,
  taskCtx: TaskRenderContext | null,
  highlight: RegExp | null
): void {
  if (!text) return;
  if (!taskCtx || !/task:/i.test(text)) {
    pushHighlightedText(out, text, highlight);
    return;
  }
  TASK_REF_RE.lastIndex = 0;
  let cursor = 0;
  let match = TASK_REF_RE.exec(text);
  while (match) {
    const start = match.index;
    const hit = match[0];
    const ref = match[1];
    const task = resolveTaskRef(taskCtx, ref);
    if (task) {
      if (start > cursor) {
        pushHighlightedText(out, text.slice(cursor, start), highlight);
      }
      const statusLabel = taskCtx.statusLabels[task.status];
      const spans = splitWithPattern(task.title, highlight);
      out.push({
        type: 'task-ref',
        plain: '',
        taskId: task.id,
        title: task.title,
        status: task.status,
        statusLabel,
        ...(spans ? { spans } : {}),
      });
      cursor = start + hit.length;
    }
    match = TASK_REF_RE.exec(text);
  }
  if (cursor < text.length) {
    pushHighlightedText(out, text.slice(cursor), highlight);
  }
}

function pushSplitMentions(
  out: RenderInline[],
  text: string,
  participants: readonly Pick<Participant, 'id' | 'name' | 'role'>[],
  viewerLower: string | undefined,
  taskCtx: TaskRenderContext | null,
  highlight: RegExp | null
): void {
  if (!text) return;
  if (!text.includes('@') || participants.length === 0) {
    pushSplitTaskRefs(out, text, taskCtx, highlight);
    return;
  }
  for (const seg of mentionSegments(text, participants as Participant[])) {
    if (seg.mention) {
      const spans = splitWithPattern(seg.text, highlight);
      out.push({
        type: 'mention',
        plain: '',
        text: seg.text,
        you: viewerLower !== undefined && seg.text.slice(1).toLowerCase() === viewerLower,
        ...(spans ? { spans } : {}),
      });
    } else {
      pushSplitTaskRefs(out, seg.text, taskCtx, highlight);
    }
  }
}

const MAX_BR_NODES = 200;

function coalesceHostileBreaks(nodes: RenderInline[]): RenderInline[] {
  let brCount = 0;
  for (const n of nodes) {
    if (n.type === 'br') brCount++;
  }
  if (brCount <= MAX_BR_NODES) return nodes;

  const compact: RenderInline[] = [];
  for (const n of nodes) {
    const ch = n.type === 'br' ? '\n' : n.type === 'text' ? n.plain : null;
    if (ch !== null) {
      const prev = compact.at(-1);
      if (prev?.type === 'text') {
        compact[compact.length - 1] = { type: 'text', plain: prev.plain + ch };
      } else {
        compact.push({ type: 'text', plain: ch });
      }
    } else {
      compact.push(n);
    }
  }
  return compact;
}

function toRenderInline(
  nodes: readonly Inline[],
  participants: readonly Pick<Participant, 'id' | 'name' | 'role'>[],
  viewerLower: string | undefined,
  taskCtx: TaskRenderContext | null,
  highlight: RegExp | null
): RenderInline[] {
  const out: RenderInline[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        pushSplitMentions(out, node.text, participants, viewerLower, taskCtx, highlight);
        break;
      case 'strong':
      case 'em':
        out.push({
          type: node.type,
          plain: '',
          children: toRenderInline(node.children, participants, viewerLower, taskCtx, highlight),
        });
        break;
      case 'formula':
        out.push({ type: 'formula', plain: '', text: node.text, display: node.display });
        break;
      case 'code': {
        const spans = splitWithPattern(node.text, highlight);
        out.push({ type: 'code', plain: '', text: node.text, ...(spans ? { spans } : {}) });
        break;
      }
      case 'br':
        out.push({ type: 'br', plain: '' });
        break;
      case 'link': {
        const href = safeHref(node.href);
        if (!href) {
          for (const child of toRenderInline(node.children, participants, viewerLower, taskCtx, highlight)) {
            out.push(child);
          }
          break;
        }
        const ref = repoRef(href);
        // Never nest interactive task-ref buttons inside an <a> element.
        const children = toRenderInline(node.children, participants, viewerLower, null, highlight);
        if (!ref) {
          out.push({ type: 'link', plain: '', href, children });
          break;
        }
        const firstChild = node.children.at(0);
        const bare =
          node.children.length === 1 &&
          firstChild?.type === 'text' &&
          safeHref(firstChild.text) === href;
        const bareSpans = bare ? splitWithPattern(ref.label, highlight) : null;
        out.push({
          type: 'link',
          plain: '',
          href,
          refKind: ref.kind,
          refIcon: REF_ICONS[ref.kind],
          ...(bare ? { bareLabel: ref.label } : {}),
          ...(bareSpans ? { bareSpans } : {}),
          children,
        });
        break;
      }
    }
  }
  return coalesceHostileBreaks(out);
}

function toRenderBlocks(
  blocks: readonly Block[],
  participants: readonly Pick<Participant, 'id' | 'name' | 'role'>[],
  viewerLower: string | undefined,
  taskCtx: TaskRenderContext | null,
  highlight: RegExp | null
): RenderBlock[] {
  return blocks.map((block): RenderBlock => {
    switch (block.type) {
      case 'paragraph':
        return { type: 'paragraph', children: toRenderInline(block.children, participants, viewerLower, taskCtx, highlight) };
      case 'heading':
        return {
          type: 'heading',
          level: block.level,
          children: toRenderInline(block.children, participants, viewerLower, taskCtx, highlight),
        };
      case 'code': {
        const spans = splitWithPattern(block.text, highlight);
        return {
          type: 'code',
          ...(block.lang !== undefined ? { lang: block.lang } : {}),
          text: block.text,
          ...(spans ? { spans } : {}),
        };
      }
      case 'quote':
        return {
          type: 'quote',
          children: toRenderBlocks(block.children, participants, viewerLower, taskCtx, highlight),
        };
      case 'rule':
        return { type: 'rule' };
      case 'list':
        return {
          type: 'list',
          ordered: block.ordered,
          start: block.start,
          items: block.items.map((item): RenderListItem => {
            const first = item.at(0);
            if (first?.type === 'paragraph') {
              const task = taskOf(first.children);
              return {
                leadInline: toRenderInline(task?.children ?? first.children, participants, viewerLower, taskCtx, highlight),
                restBlocks: toRenderBlocks(item.slice(1), participants, viewerLower, taskCtx, highlight),
                ...(task ? { task: task.state } : {}),
              };
            }
            return {
              leadInline: null,
              restBlocks: toRenderBlocks(item, participants, viewerLower, taskCtx, highlight),
            };
          }),
        };
      case 'table': {
        const colCount = block.header.length;
        const header: RenderTableCell[] = block.header.map((cell, at) => ({
          alignClass: alignClassOf(block.align[at]),
          nodes: toRenderInline(cell, participants, viewerLower, taskCtx, highlight),
        }));
        const rows: RenderTableCell[][] = block.rows.map(row =>
          Array.from({ length: colCount }, (_, at) => ({
            alignClass: alignClassOf(block.align[at]),
            nodes: row[at] ? toRenderInline(row[at], participants, viewerLower, taskCtx, highlight) : [],
          }))
        );
        return { type: 'table', header, rows };
      }
    }
  });
}

const FIRST_STRONG_RE = /[\p{L}\u200E\u200F]/u;
const STRONG_RTL_RE =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\u200F]/u;

function detectTextDirection(text: string): 'ltr' | 'rtl' | null {
  const match = FIRST_STRONG_RE.exec(text);
  if (!match) return null;
  return STRONG_RTL_RE.test(match[0]) ? 'rtl' : 'ltr';
}

function detectInlineDirection(nodes: readonly RenderInline[]): 'ltr' | 'rtl' | null {
  for (const node of nodes) {
    let dir: 'ltr' | 'rtl' | null = null;
    switch (node.type) {
      case 'text':
        dir = detectTextDirection(node.plain);
        break;
      case 'mark':
      case 'mention':
      case 'code':
        dir = detectTextDirection(node.text);
        break;
      case 'task-ref':
        dir = detectTextDirection(node.statusLabel);
        break;
      case 'strong':
      case 'em':
        dir = detectInlineDirection(node.children);
        break;
      case 'link':
        dir = node.bareLabel ? detectTextDirection(node.bareLabel) : detectInlineDirection(node.children);
        break;
      case 'formula':
      case 'br':
        break;
    }
    if (dir) return dir;
  }
  return null;
}

function detectBlocksDirection(blocks: readonly RenderBlock[]): 'ltr' | 'rtl' | null {
  for (const block of blocks) {
    let dir: 'ltr' | 'rtl' | null = null;
    switch (block.type) {
      case 'paragraph':
      case 'heading':
        dir = detectInlineDirection(block.children);
        break;
      case 'code':
        dir = (block.lang ? detectTextDirection(block.lang) : null) ?? detectTextDirection(block.text);
        break;
      case 'quote':
        dir = detectBlocksDirection(block.children);
        break;
      case 'list':
        for (const item of block.items) {
          dir =
            (item.leadInline ? detectInlineDirection(item.leadInline) : null) ??
            detectBlocksDirection(item.restBlocks);
          if (dir) break;
        }
        break;
      case 'table':
        for (const cell of block.header) {
          dir = detectInlineDirection(cell.nodes);
          if (dir) break;
        }
        if (!dir) {
          for (const row of block.rows) {
            for (const cell of row) {
              dir = detectInlineDirection(cell.nodes);
              if (dir) break;
            }
            if (dir) break;
          }
        }
        break;
      case 'rule':
        break;
    }
    if (dir) return dir;
  }
  return null;
}

@Component({
  selector: 'div[mrMarkdown]',
  imports: [NgTemplateOutlet, Check, Formula, Icon, Tooltip],
  templateUrl: './markdown.html',
  styleUrl: './markdown.css',
  host: {
    class: 'mr-markdown',
    '[attr.dir]': 'textDir()',
  },
})
export class Markdown {
  readonly blocks = input.required<readonly Block[]>();
  readonly participants = input<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly tasks = input<readonly MarkdownTaskRef[]>([]);
  readonly taskStatusLabels = input<MarkdownTaskStatusLabels>(DEFAULT_TASK_STATUS_LABELS);
  readonly tableLabel = input<string>('Table');
  /** What a checklist item's box says to a screen reader. */
  readonly taskLabels = input<{ readonly done: string; readonly open: string }>({ done: 'Done', open: 'To do' });
  readonly highlightQuery = input<string>('');

  readonly openTask = output<string>();

  private readonly blockHints = computed<BlockHints>(() => {
    const hints: BlockHints = { hasMention: false, hasTaskRef: false };
    scanBlocksForHints(this.blocks(), hints);
    return hints;
  });

  protected readonly renderedBlocks = computed<readonly RenderBlock[]>(() => {
    const blocks = this.blocks();
    const { hasMention, hasTaskRef } = this.blockHints();
    const people = hasMention ? this.participants() : EMPTY_PARTICIPANTS;
    const viewer = hasMention ? this.viewerId() : undefined;
    const viewerLower = viewer
      ? people.find(p => p.id === viewer)?.name.toLowerCase()
      : undefined;
    const taskCtx = hasTaskRef ? getCachedTaskContext(this.tasks(), this.taskStatusLabels()) : null;
    const highlight = buildHighlightPattern(this.highlightQuery());
    return toRenderBlocks(blocks, people, viewerLower, taskCtx, highlight);
  });

  /**
   * Explicit base direction computed once in O(n) from the first strong character instead of `dir="auto"`,
   * avoiding Chromium's O(n²) directionality recalculations during large incremental DOM insertions while
   * keeping lists, blockquotes, and tables aligned with the message's direction.
   */
  protected readonly textDir = computed<'ltr' | 'rtl'>(
    () => detectBlocksDirection(this.renderedBlocks()) ?? 'ltr'
  );
}
