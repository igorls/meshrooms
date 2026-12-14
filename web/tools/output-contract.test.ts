import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hasPseudoMarker, shapeOutput } from './shape-output';
import { analyzeSize } from './size-report';

const webRoot = resolve(import.meta.dir, '..');

function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string, prefix: string) => {
    for (const name of readdirSync(folder).sort()) {
      const full = join(folder, name);
      const rel = `${prefix}${name}`;
      if (name === 'assets' || name === 'icons') {
        walk(full, `${rel}/`);
      } else {
        out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir, '');
  return out;
}

describe('output contract & double-build determinism', () => {
  test('only a single on-demand math renderer gets the math budget', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-math-size-'));
    try {
      mkdirSync(join(dir, 'assets'));
      const index = join(dir, 'index.html');
      const chunk = join(dir, 'assets', 'chunk.js');
      const markers = Buffer.from('KaTeX parse error katex-mathml application/x-tex');
      const bytes = randomBytes(72 * 1024);
      writeFileSync(index, '');
      writeFileSync(chunk, bytes);
      expect(analyzeSize(dir).violations[0]).toContain('65536 B');
      writeFileSync(chunk, Buffer.concat([markers, bytes]));
      expect(analyzeSize(dir).violations).toEqual([]);
      writeFileSync(index, '<script src="/assets/chunk.js"></script>');
      expect(analyzeSize(dir).violations).toContain('KaTeX must load on demand');
      writeFileSync(index, '');
      writeFileSync(chunk, Buffer.concat([markers, bytes, randomBytes(12 * 1024)]));
      expect(analyzeSize(dir).violations[0]).toContain('81920 B');
      writeFileSync(join(dir, 'assets', 'other.js'), markers);
      expect(analyzeSize(dir).violations).toContain('Multiple KaTeX bundles found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('allows the KaTeX bracket definitions but still checks the rest of the chunk', () => {
    const definitions = 'm("\\\\mathopen{\\\\char`⟦}");m(`⟦`,`\\\\llbracket`);';
    expect(hasPseudoMarker(definitions, 'js')).toBe(false);
    expect(hasPseudoMarker(definitions, 'css')).toBe(true);
    expect(hasPseudoMarker(definitions + 'const label = "⟦Inbox⟧";', 'js')).toBe(true);
    expect(hasPseudoMarker('/* ⟦ */', 'js')).toBe(true);
  });

  test('shapeOutput passes all gates and produces byte-identical consecutive builds', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mr-output-contract-'));
    try {
      const outA = join(tmp, 'out-a');
      const outB = join(tmp, 'out-b');
      const licA = join(tmp, 'lic-a.txt');
      const licB = join(tmp, 'lic-b.txt');

      const build1 = spawnSync('bun', ['run', 'ng', 'build', '--configuration', 'production'], {
        cwd: webRoot,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
      expect(build1.status).toBe(0);
      const shapedA = shapeOutput({
        buildDir: join(webRoot, 'dist'),
        outDir: outA,
        publicDir: join(webRoot, 'public'),
        licensesOut: licA,
      });

      const build2 = spawnSync('bun', ['run', 'ng', 'build', '--configuration', 'production'], {
        cwd: webRoot,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
      expect(build2.status).toBe(0);
      const shapedB = shapeOutput({
        buildDir: join(webRoot, 'dist'),
        outDir: outB,
        publicDir: join(webRoot, 'public'),
        licensesOut: licB,
      });

      expect(hashTree(outA)).toEqual(hashTree(outB));
      expect(Object.keys(shapedA.manifest).some(k => /^assets\/favicon-[a-f0-9]{8}\.svg$/.test(k))).toBe(true);
      expect(Object.keys(shapedA.manifest).some(k => /^assets\/worker-[A-Za-z0-9_-]+\.js$/.test(k))).toBe(true);
      expect(shapedA.manifest['manifest.webmanifest']).toBeTruthy();
      expect(shapedA.manifest['sw.js']).toBeTruthy();
      expect(shapedA.manifest['icons/icon-192.png']).toBeTruthy();
      expect(shapedA.manifest['icons/icon-512.png']).toBeTruthy();
      expect(shapedA.manifest['icons/icon-maskable-192.png']).toBeTruthy();
      expect(shapedA.manifest['icons/icon-maskable-512.png']).toBeTruthy();
      expect(shapedA.manifest['icons/apple-touch-icon.png']).toBeTruthy();
      expect(existsSync(licA)).toBe(true);
      expect(shapedB.size.initialJsGzip).toBeLessThanOrEqual(230 * 1024);
      expect(shapedB.size.initialCssGzip).toBeLessThanOrEqual(30 * 1024);

      // Gate check: pseudo marker ⟦ in production asset must fail
      const outBad = join(tmp, 'out-bad');
      const firstJs = Object.keys(shapedA.manifest).find(k => k.endsWith('.js'))!;
      shapeOutput({
        buildDir: join(webRoot, 'dist'),
        outDir: outBad,
        publicDir: join(webRoot, 'public'),
        licensesOut: join(tmp, 'lic-bad.txt'),
      });
      const rawJsPath = join(webRoot, 'dist', 'browser', firstJs.replace('assets/', ''));
      const originalJs = readFileSync(rawJsPath, 'utf8');
      writeFileSync(rawJsPath, `${originalJs}\n/* \u27e6 */\n`, 'utf8');
      try {
        expect(() =>
          shapeOutput({
            buildDir: join(webRoot, 'dist'),
            outDir: outBad,
            publicDir: join(webRoot, 'public'),
            licensesOut: join(tmp, 'lic-bad2.txt'),
          })
        ).toThrow(/pseudo-locale marker/);
      } finally {
        writeFileSync(rawJsPath, originalJs, 'utf8');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
