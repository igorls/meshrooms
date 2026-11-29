import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';

const i18nRoot = resolve(import.meta.dirname, '..', '..', 'src', 'i18n');

type Catalogue = Record<string, string>;

function flatten(value: unknown, prefix = '', out: Catalogue = {}): Catalogue {
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (typeof value === 'string') {
    out[prefix] = value;
  }
  return out;
}

function loadLocale(locale: string): Catalogue {
  const out: Catalogue = {};
  for (const file of readdirSync(join(i18nRoot, locale)).filter(f => f.endsWith('.json'))) {
    const ns = file.replace(/\.json$/, '');
    flatten(JSON.parse(readFileSync(join(i18nRoot, locale, file), 'utf8')), ns, out);
  }
  return out;
}

export interface PtBrAuditData {
  /** English catalogue strings that pt-BR translates differently; any of them on a pt-BR page is a leak. */
  englishOnly: string[];
  /** Every catalogue key (`ns.path.to.key`, and without the namespace): seeing one on screen means a raw key leaked. */
  keys: string[];
}

let cached: PtBrAuditData | undefined;

export function ptBrAuditData(): PtBrAuditData {
  if (cached) return cached;
  const en = loadLocale('en');
  const pt = loadLocale('pt-BR');
  const ptValues = Object.values(pt);
  const englishOnly = new Set<string>();
  for (const [key, text] of Object.entries(en)) {
    const translated = pt[key];
    if (translated === undefined || translated === text) continue;
    // Whole, literal phrases only: no ICU placeholders, no markup, at least two words.
    if (/[{}<>]/.test(text) || !/\s/.test(text.trim()) || text.trim().length < 8) continue;
    // A phrase pt-BR itself contains (a brand, a code sample) is not a leak.
    if (ptValues.some(v => v.includes(text))) continue;
    englishOnly.add(text.trim());
  }
  const keys = new Set<string>();
  for (const key of Object.keys(en)) {
    keys.add(key);
    const bare = key.slice(key.indexOf('.') + 1);
    if (bare.includes('.')) keys.add(bare);
  }
  cached = { englishOnly: [...englishOnly].sort((a, b) => b.length - a.length), keys: [...keys] };
  return cached;
}

/** Visible text plus the accessible strings (aria-label, placeholder, title) of visible elements. */
async function visibleStrings(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const isVisible = (el: Element): boolean => {
      if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const out: string[] = [document.title];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!text || !el || !isVisible(el) || el.closest('code, pre, [mrCode], script, style')) continue;
      out.push(text);
    }
    for (const el of Array.from(document.querySelectorAll('[aria-label], [placeholder], [title]'))) {
      if (!isVisible(el)) continue;
      for (const attr of ['aria-label', 'placeholder', 'title']) {
        const v = el.getAttribute(attr);
        if (v) out.push(v.replace(/\s+/g, ' ').trim());
      }
    }
    // Whole block texts too, so a phrase split across inline elements is still caught.
    for (const el of Array.from(document.querySelectorAll('p, h1, h2, h3, label, button, a, li, [role="alert"], [role="status"]'))) {
      if (!isVisible(el)) continue;
      const t = (el as HTMLElement).innerText?.replace(/\s+/g, ' ').trim();
      if (t) out.push(t);
    }
    return out;
  });
}

/**
 * Leaks on a pt-BR surface: English catalogue phrases, raw catalogue keys, and 12-hour English clock times.
 * `allow` lists user-provided fixture text (room titles, names, messages) that may legitimately be English.
 */
export async function collectPtBrLeaks(page: Page, surface: string, allow: readonly string[] = []): Promise<string[]> {
  const { englishOnly, keys } = ptBrAuditData();
  const strings = (await visibleStrings(page)).map(s => allow.reduce((acc, a) => acc.split(a).join(' '), s));
  const leaks = new Set<string>();
  for (const s of strings) {
    for (const phrase of englishOnly) {
      if (s.includes(phrase)) leaks.add(`[${surface}] English "${phrase}" in "${s.slice(0, 120)}"`);
    }
    for (const token of s.split(/\s+/)) {
      const bare = token.replace(/^[^\w]+|[^\w]+$/g, '');
      if (bare.includes('.') && keys.includes(bare)) leaks.add(`[${surface}] raw key "${bare}"`);
    }
    if (/\b\d{1,2}:\d{2}\s?(?:AM|PM)\b/.test(s)) leaks.add(`[${surface}] 12-hour English time in "${s.slice(0, 80)}"`);
  }
  return [...leaks];
}
