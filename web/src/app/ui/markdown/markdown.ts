import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input } from '@angular/core';
import { mentionSegments } from '@domain/collab';
import { repoRef, safeHref, type Block, type Inline, type RepoRef, type TableAlign } from '@domain/markdown';
import type { Participant } from '@domain/room';
import { Icon } from '../icon/icon';
import type { IconName } from '../icon/icons';

export interface HighlightSpan {
  readonly text: string;
  readonly marked: boolean;
}

export type RenderInline =
  | { readonly type: 'text'; readonly plain: string }
  | { readonly type: 'mark'; readonly plain: ''; readonly text: string }
  | {
      readonly type: 'mention';
      readonly plain: '';
      readonly text: string;
      readonly you: boolean;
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

function pushSplitMentions(
  out: RenderInline[],
  text: string,
  participants: readonly Pick<Participant, 'id' | 'name' | 'role'>[],
  viewerLower: string | undefined,
  highlight: RegExp | null
): void {
  if (!text) return;
  if (!text.includes('@') || participants.length === 0) {
    pushHighlightedText(out, text, highlight);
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
      pushHighlightedText(out, seg.text, highlight);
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
  highlight: RegExp | null
): RenderInline[] {
  const out: RenderInline[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        pushSplitMentions(out, node.text, participants, viewerLower, highlight);
        break;
      case 'strong':
      case 'em':
        out.push({
          type: node.type,
          plain: '',
          children: toRenderInline(node.children, participants, viewerLower, highlight),
        });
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
          for (const child of toRenderInline(node.children, participants, viewerLower, highlight)) {
            out.push(child);
          }
          break;
        }
        const ref = repoRef(href);
        const children = toRenderInline(node.children, participants, viewerLower, highlight);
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
  highlight: RegExp | null
): RenderBlock[] {
  return blocks.map((block): RenderBlock => {
    switch (block.type) {
      case 'paragraph':
        return { type: 'paragraph', children: toRenderInline(block.children, participants, viewerLower, highlight) };
      case 'heading':
        return {
          type: 'heading',
          level: block.level,
          children: toRenderInline(block.children, participants, viewerLower, highlight),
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
          children: toRenderBlocks(block.children, participants, viewerLower, highlight),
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
                leadInline: toRenderInline(task?.children ?? first.children, participants, viewerLower, highlight),
                restBlocks: toRenderBlocks(item.slice(1), participants, viewerLower, highlight),
                ...(task ? { task: task.state } : {}),
              };
            }
            return {
              leadInline: null,
              restBlocks: toRenderBlocks(item, participants, viewerLower, highlight),
            };
          }),
        };
      case 'table': {
        const colCount = block.header.length;
        const header: RenderTableCell[] = block.header.map((cell, at) => ({
          alignClass: alignClassOf(block.align[at]),
          nodes: toRenderInline(cell, participants, viewerLower, highlight),
        }));
        const rows: RenderTableCell[][] = block.rows.map(row =>
          Array.from({ length: colCount }, (_, at) => ({
            alignClass: alignClassOf(block.align[at]),
            nodes: row[at] ? toRenderInline(row[at], participants, viewerLower, highlight) : [],
          }))
        );
        return { type: 'table', header, rows };
      }
    }
  });
}

@Component({
  selector: 'div[mrMarkdown]',
  imports: [NgTemplateOutlet, Icon],
  templateUrl: './markdown.html',
  styleUrl: './markdown.css',
  host: {
    class: 'mr-markdown',
    dir: 'auto',
  },
})
export class Markdown {
  readonly blocks = input.required<readonly Block[]>();
  readonly participants = input<readonly Pick<Participant, 'id' | 'name' | 'role'>[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly tableLabel = input<string>('Table');
  /** What a checklist item's box says to a screen reader. */
  readonly taskLabels = input<{ readonly done: string; readonly open: string }>({ done: 'Done', open: 'To do' });
  readonly highlightQuery = input<string>('');

  protected readonly renderedBlocks = computed<readonly RenderBlock[]>(() => {
    const people = this.participants();
    const viewer = this.viewerId();
    const viewerLower = viewer
      ? people.find(p => p.id === viewer)?.name.toLowerCase()
      : undefined;
    const highlight = buildHighlightPattern(this.highlightQuery());
    return toRenderBlocks(this.blocks(), people, viewerLower, highlight);
  });
}
