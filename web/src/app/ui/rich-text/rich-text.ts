import { NgTemplateOutlet } from '@angular/common';
import { Component, TemplateRef, computed, contentChildren, input } from '@angular/core';
import { RichSlot } from './rich-slot';

export type RichTag = 'b' | 'em' | 'code' | 'kbd';

export type RichTextNode =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'tag'; readonly tag: RichTag; readonly children: readonly RichTextNode[] }
  | { readonly kind: 'slot'; readonly name: string };

const SIMPLE_TAGS = new Set<RichTag>(['b', 'em', 'code', 'kbd']);

export function tokenizeRichText(source: string): readonly RichTextNode[] {
  const root: RichTextNode[] = [];
  const stack: Array<{ tag: RichTag; children: RichTextNode[]; rawOpen: string }> = [];
  const pushText = (target: RichTextNode[], value: string) => {
    if (!value) return;
    const prev = target.at(-1);
    if (prev?.kind === 'text') {
      target[target.length - 1] = { kind: 'text', value: prev.value + value };
    } else {
      target.push({ kind: 'text', value });
    }
  };
  const currentTarget = () => stack.at(-1)?.children ?? root;

  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*)?(\/?)>/g;
  let lastIndex = 0;
  for (const match of source.matchAll(tagPattern)) {
    const idx = match.index;
    if (idx > lastIndex) {
      pushText(currentTarget(), source.slice(lastIndex, idx));
    }
    lastIndex = idx + match[0].length;

    const isClose = match[1] === '/';
    const rawName = match[2].toLowerCase();
    const attrs = match[3] || '';
    const selfClose = match[4] === '/';

    if (rawName === 'slot' && !isClose) {
      const nameMatch = /\bname\s*=\s*["']([a-zA-Z0-9_-]+)["']/.exec(attrs);
      if (nameMatch) {
        currentTarget().push({ kind: 'slot', name: nameMatch[1] });
        continue;
      }
    }
    if (rawName === 'slot' && isClose) {
      continue;
    }

    if (rawName.startsWith('slot-')) {
      const slotName = rawName.slice('slot-'.length);
      if (!isClose && slotName) {
        currentTarget().push({ kind: 'slot', name: slotName });
      }
      continue;
    }

    if (SIMPLE_TAGS.has(rawName as RichTag) && !attrs.trim() && !selfClose) {
      const tag = rawName as RichTag;
      if (!isClose) {
        stack.push({ tag, children: [], rawOpen: match[0] });
        continue;
      }
      const top = stack.at(-1);
      if (top?.tag === tag) {
        stack.pop();
        currentTarget().push({ kind: 'tag', tag, children: top.children });
        continue;
      }
    }

    pushText(currentTarget(), match[0]);
  }

  if (lastIndex < source.length) {
    pushText(currentTarget(), source.slice(lastIndex));
  }

  while (stack.length > 0) {
    const unclosed = stack.pop();
    if (!unclosed) continue;
    const target = currentTarget();
    pushText(target, unclosed.rawOpen);
    for (const child of unclosed.children) {
      if (child.kind === 'text') pushText(target, child.value);
      else target.push(child);
    }
  }

  return root;
}

@Component({
  selector: 'span[mrRichText]',
  imports: [NgTemplateOutlet],
  templateUrl: './rich-text.html',
  styleUrl: './rich-text.css',
})
export class RichText {
  readonly text = input.required<string>();
  private readonly slotRefs = contentChildren(RichSlot);

  protected readonly nodes = computed(() => tokenizeRichText(this.text()));

  protected readonly slotsByName = computed(() => {
    const map = new Map<string, TemplateRef<unknown>>();
    for (const slot of this.slotRefs()) {
      map.set(slot.name(), slot.template);
    }
    return map;
  });
}
