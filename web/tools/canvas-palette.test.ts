import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const webRoot = resolve(import.meta.dir, '..');
const tokensCss = readFileSync(join(webRoot, 'src', 'styles', 'tokens.css'), 'utf8');

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('Canvas palette contrast and token exclusions (03 §6.2)', () => {
  const blocks = {
    light: tokensCss.slice(0, tokensCss.indexOf('@media (prefers-color-scheme: dark)')),
    dark: tokensCss.slice(tokensCss.indexOf(":root[data-theme='dark']")),
  };

  test('all 8 remote-cursor namepills meet >= 4.5:1 WCAG AA contrast in light and dark themes', () => {
    for (const [theme, block] of Object.entries(blocks)) {
      const onAccent = /--color-text-on-accent:\s*(#[0-9a-f]{6})/i.exec(block)?.[1];
      expect(onAccent, `${theme} --color-text-on-accent`).toBeTruthy();
      for (let i = 0; i < 8; i++) {
        const bg = new RegExp(`--canvas-person-${String(i)}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1];
        expect(bg, `${theme} --canvas-person-${String(i)}`).toBeTruthy();
        expect(contrastRatio(onAccent!, bg!), `${theme} person-${String(i)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test('all 8 remote-cursor colors meet >= 3:1 WCAG 1.4.11 non-text contrast against the canvas surface', () => {
    for (const [theme, block] of Object.entries(blocks)) {
      const surface = /--color-surface:\s*(#[0-9a-f]{6})/i.exec(block)?.[1];
      expect(surface, `${theme} --color-surface`).toBeTruthy();
      for (let i = 0; i < 8; i++) {
        const bg = new RegExp(`--canvas-person-${String(i)}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1];
        expect(bg, `${theme} --canvas-person-${String(i)}`).toBeTruthy();
        expect(contrastRatio(bg!, surface!), `${theme} person-${String(i)} on surface`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  test('no person cursor color equals --color-focus or --color-agent', () => {
    for (const [theme, block] of Object.entries(blocks)) {
      const focus = /--color-focus:\s*(#[0-9a-f]{6})/i.exec(block)?.[1]?.toLowerCase();
      const agent = /--color-agent:\s*(#[0-9a-f]{6})/i.exec(block)?.[1]?.toLowerCase();
      for (let i = 0; i < 8; i++) {
        const bg = new RegExp(`--canvas-person-${String(i)}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1]?.toLowerCase();
        expect(bg, `${theme} person-${String(i)} != focus`).not.toBe(focus);
        expect(bg, `${theme} person-${String(i)} != agent`).not.toBe(agent);
      }
    }
  });
});
