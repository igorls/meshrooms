import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type UiBuild = 'react' | 'angular';

export interface DualBuildDir {
  /** The directory the coordinator serves (`MESHROOMS_BROWSER_DIST_DIR`). */
  readonly dir: string;
  /** Which build's `index.html` is currently served for `/rooms`, `/devices` and `/r/:id`. */
  readonly current: UiBuild;
  /** Swap the served `index.html`; the coordinator reads files per request, so the next navigation boots that build. */
  use(build: UiBuild): void;
  dispose(): void;
}

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
export const REACT_DIST = resolve(repoRoot, 'dist');
export const ANGULAR_DIST = resolve(repoRoot, 'web', 'dist-served');

/**
 * A known React-only defect under the real CSP: the released React CSS inlines one small Manrope subset as a
 * data: URL, which `font-src 'self'` blocks. The Angular build never inlines fonts, so the compat specs tolerate
 * this exact console error only on tabs that still run React and keep strict guards on every Angular tab.
 */
export const REACT_INLINE_FONT_CSP =
  /Loading the font 'data:font\/woff2;base64,[^']*' violates the following Content Security Policy directive: "font-src 'self'"/;

/** Guard options for a tab that runs (or ran) the React build: only the inline-font defect above is tolerated. */
export const REACT_TAB_GUARDS = {
  allowConsoleErrors: [REACT_INLINE_FONT_CSP],
  allowCspViolations: [/^font-src: data$/],
} as const;

/**
 * One served directory holding BOTH builds' hashed assets side by side (their names never collide), so a
 * single coordinator origin can serve React to one tab and Angular to the next (a deploy, or a mixed-version
 * window), while every tab shares the same origin storage: IndexedDB `meshrooms-browser-v1`, Web Storage,
 * BroadcastChannel and Web Locks. Only `index.html` is swapped.
 */
export function createDualBuildDir(initial: UiBuild = 'react'): DualBuildDir {
  for (const [name, dist] of [
    ['React (`bun run build`)', REACT_DIST],
    ['Angular (`bun run --cwd web build:e2e`)', ANGULAR_DIST],
  ] as const) {
    if (!existsSync(join(dist, 'index.html'))) {
      throw new Error(`The ${name} build is missing; build it before running the compat specs.`);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'mr-e2e-dual-ui-'));
  const reactAssets = readdirSync(join(REACT_DIST, 'assets'));
  const angularAssets = new Set(readdirSync(join(ANGULAR_DIST, 'assets')));
  const collisions = reactAssets.filter(name => angularAssets.has(name));
  if (collisions.length) throw new Error(`React and Angular assets collide: ${collisions.join(', ')}`);
  cpSync(join(REACT_DIST, 'assets'), join(dir, 'assets'), { recursive: true });
  cpSync(join(ANGULAR_DIST, 'assets'), join(dir, 'assets'), { recursive: true });
  for (const entry of readdirSync(ANGULAR_DIST)) {
    if (entry === 'assets' || entry === 'index.html') continue;
    cpSync(join(ANGULAR_DIST, entry), join(dir, entry), { recursive: true });
  }

  let current: UiBuild = initial;
  const use = (build: UiBuild) => {
    copyFileSync(join(build === 'react' ? REACT_DIST : ANGULAR_DIST, 'index.html'), join(dir, 'index.html'));
    current = build;
  };
  use(initial);

  return {
    dir,
    get current() {
      return current;
    },
    use,
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
