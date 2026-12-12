import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const webTokensPath = resolve(root, 'web/src/styles/tokens.css');
const desktopStylePath = resolve(root, 'desktop/ui/style.css');
const desktopHomePath = resolve(root, 'desktop/ui/home.css');
const desktopApprovalsPath = resolve(root, 'desktop/ui/approvals.css');
const designMdPath = resolve(root, 'DESIGN.md');

function parseLightTokens(css: string): Map<string, string> {
  const rootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  if (!rootMatch) throw new Error('Missing :root block in tokens.css');
  const map = new Map<string, string>();
  for (const m of rootMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(m[1], m[2].trim());
  }
  return map;
}

function normalizeHex(val: string): string {
  const lower = val.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(lower)) {
    return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
  }
  return lower;
}

function remToPx(val: string): string {
  const m = /^([0-9.]+)rem$/i.exec(val.trim());
  if (!m) return val.trim();
  return `${Number(m[1]) * 16}px`;
}

describe('Web tokens, desktop/ui, and DESIGN.md front-matter sync', () => {
  const tokensCss = readFileSync(webTokensPath, 'utf8');
  const tokens = parseLightTokens(tokensCss);
  const desktopStyle = readFileSync(desktopStylePath, 'utf8');
  const desktopHome = readFileSync(desktopHomePath, 'utf8');
  const desktopDialogs = readFileSync(resolve(root, 'desktop/ui/pair.css'), 'utf8');
  const desktopTokens = parseLightTokens(desktopStyle);
  const desktopApprovals = readFileSync(desktopApprovalsPath, 'utf8');
  const designMd = readFileSync(designMdPath, 'utf8');

  test('desktop/ui accent, surface/radius, and control height stay synced with web tokens.css', () => {
    const webAccent = normalizeHex(tokens.get('--color-accent') ?? '');
    const desktopAccentMatch = /:root\s*\{[^}]*--accent:\s*([^;]+);/.exec(desktopStyle);
    expect(desktopAccentMatch).toBeTruthy();
    expect(normalizeHex(desktopAccentMatch![1])).toBe(webAccent);

    // desktop/ui/home.css documents intentional divergences and points to web/src/styles/tokens.css
    expect(desktopHome).toContain('web/src/styles/tokens.css');

    // Control height & radius parity: 44px primary target, 8px control radius, 12px surface radius
    expect(tokens.get('--control-height')).toBe('44px');
    expect(desktopTokens.get('--control-height')).toBe(tokens.get('--control-height'));
    expect(desktopDialogs).toMatch(/button\.primary\s*\{[^}]*min-height: var\(--control-height\)/);
    expect(tokens.get('--radius-control')).toBe('8px');
    expect(desktopTokens.get('--radius-control')).toBe(tokens.get('--radius-control'));
    expect(desktopHome).toContain('border-radius: var(--radius-control)');
    expect(desktopDialogs).toContain('border-radius: var(--radius-control)');
    expect(tokens.get('--radius-surface')).toBe('12px');
    expect(desktopTokens.get('--radius-surface')).toBe(tokens.get('--radius-surface'));
    expect(desktopHome).toContain('border-radius: var(--radius-surface)');
    expect(desktopApprovals).toContain('border-radius: var(--radius-surface)');
  });

  test('DESIGN.md front matter matches web/src/styles/tokens.css and uses page instead of canvas', () => {
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(designMd);
    expect(fmMatch).toBeTruthy();
    const fm = fmMatch![1];

    // Canvas renamed to page in M6 (03-design-system-and-components.md §2.1)
    expect(fm).not.toMatch(/^\s+canvas:/m);
    expect(fm).toContain(`page: "${normalizeHex(tokens.get('--color-page')!)}"`);

    const colorKeys = [
      'accent',
      'accent-hover',
      'accent-ink',
      'accent-tint',
      'accent-soft',
      'text',
      'text-muted',
      'text-subtle',
      'text-secondary',
      'border',
      'border-field',
      'border-control',
      'surface',
      'surface-2',
      'surface-soft',
      'surface-switch',
      'page',
      'rail',
      'rail-active',
      'rail-text',
      'rail-secondary',
      'focus',
      'live',
      'online',
      'working',
      'offline',
      'agent',
      'phone',
      'success-bg',
      'success-text',
      'error-bg',
      'error-text',
      'warn-bg',
      'warn-text',
    ];
    for (const key of colorKeys) {
      const expected = normalizeHex(tokens.get(`--color-${key}`) ?? '');
      expect(expected).not.toBe('');
      expect(fm).toContain(`${key}: "${expected}"`);
    }

    const radiusKeys = ['label', 'control', 'card', 'surface', 'dialog', 'sheet', 'pill', 'round'];
    for (const key of radiusKeys) {
      const expected = tokens.get(`--radius-${key}`);
      expect(expected).toBeTruthy();
      expect(fm).toContain(`${key}: "${expected}"`);
    }

    for (let i = 1; i <= 9; i++) {
      const key = `space-${i}`;
      const expected = tokens.get(`--${key}`);
      expect(expected).toBeTruthy();
      expect(fm).toContain(`${key}: "${expected}"`);
    }

    expect(fm).toContain(`fontSize: "${remToPx(tokens.get('--text-micro')!)}"`);
    expect(fm).toContain(`fontSize: "${remToPx(tokens.get('--text-body')!)}"`);
    expect(fm).toContain(`fontSize: "${remToPx(tokens.get('--text-heading')!)}"`);
  });
});
