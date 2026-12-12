import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSite, SITE_FILES } from '../site/build';

const root = join(import.meta.dir, '..');
const out = mkdtempSync(join(tmpdir(), 'meshrooms-site-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

test('the committed meshrooms.ai pages are what site/ builds (run `bun run build:site` after changing site/ or releasing)', async () => {
  await buildSite(out);
  for (const file of SITE_FILES) {
    expect(readFileSync(join(root, 'website', file), 'utf8'), file).toBe(readFileSync(join(out, file), 'utf8'));
  }
});

test('the pages stay inside the site Content-Security-Policy: nothing inline, nothing from another host', () => {
  for (const file of ['index.html', 'pt/index.html']) {
    const html = readFileSync(join(root, 'website', file), 'utf8');
    // style-src and script-src are 'self' only: an inline style attribute, <style> or inline <script> is blocked.
    expect(html, file).not.toMatch(/\sstyle="/);
    expect(html, file).not.toMatch(/<style[\s>]/);
    expect([...html.matchAll(/<script\b[^>]*>/g)].every(m => /\ssrc="\//.test(m[0])), file).toBe(true);
    expect(html, file).not.toMatch(/\son[a-z]+="/);
    // Stylesheets, scripts, fonts and images come from the site itself.
    for (const m of html.matchAll(/<(?:link|script|img)\b[^>]*\s(?:href|src)="([^"]+)"/g)) {
      const tag = m[0];
      if (/rel="(?:canonical|alternate)"/.test(tag)) continue;
      expect(m[1], `${file}: ${tag}`).toMatch(/^\//);
    }
  }
  for (const cssFile of ['website/styles.css', 'website/pt/styles.css']) {
    const css = readFileSync(join(root, cssFile), 'utf8');
    for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/g)) expect(m[1], cssFile).toMatch(/^(\/|data:|#)/);
    expect(css, cssFile).not.toMatch(/@import/);
  }
});

test('both landing pages include a clear My rooms / Minhas salas link to /rooms in the top nav', () => {
  const en = readFileSync(join(root, 'website/index.html'), 'utf8');
  const pt = readFileSync(join(root, 'website/pt/index.html'), 'utf8');
  expect(en).toContain('<a class="nav-rooms" href="/rooms">My rooms</a>');
  expect(pt).toContain('<a class="nav-rooms" href="/rooms">Minhas salas</a>');
});

test('the Windows preview links to a copyable, public source build in both languages', () => {
  const guide = readFileSync(join(root, 'docs/desktop-shell.md'), 'utf8');
  const command = guide.match(/```powershell\r?\n([^\r\n]+)\r?\n```/)?.[1];
  expect(command).toBe('Invoke-RestMethod https://meshrooms.ai/desktop.ps1 | Invoke-Expression');
  const script = readFileSync(join(root, 'website/desktop.ps1'), 'utf8');
  expect(script).toContain('git clone --depth 1 https://github.com/igorls/meshrooms.git meshrooms-desktop');
  expect(script).toContain('bun install --frozen-lockfile');
  expect(script).toContain('bun run web:install');
  expect(script).toContain('bun run desktop:bridge');
  expect(script).toContain('bun run desktop:build');
  for (const file of ['index.html', 'pt/index.html']) {
    const html = readFileSync(join(root, 'website', file), 'utf8');
    expect(html.match(/<nav id="nav-links".*?<\/nav>/s)?.[0]).toContain('href="#desktop"');
    expect(html).toContain('id="desktop"');
    expect(html).toContain('data-build-copy');
    expect(html.match(/<code data-build-command>([^<]+)<\/code>/)?.[1]).toBe(command);
    expect(html).toContain('href="/desktop.ps1"');
  }
});

test.skipIf(process.platform !== 'win32')('the Windows preview stops on failure and prints the local installer only on success', () => {
  const bin = join(out, 'fake tools');
  mkdirSync(bin);
  // Only these stand-ins are on PATH. No downloads, real package managers or compilers.
  const stub = (name: string, lines: string[]) =>
    writeFileSync(join(bin, name + '.cmd'), ['@echo off', ...lines, 'exit /b 0', ''].join('\r\n'));
  for (const tool of ['node', 'cargo', 'rustc']) stub(tool, []);
  stub('git', ['mkdir meshrooms-desktop']);
  stub('bun', [
    'if "%2"=="%FAIL_STEP%" exit /b 9',
    'if "%2"=="desktop:build" (',
    '  mkdir desktop\\src-tauri\\target\\release\\bundle\\nsis',
    '  type nul > desktop\\src-tauri\\target\\release\\bundle\\nsis\\Meshrooms_test_x64-setup.exe',
    ')',
  ]);
  const ps = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0');
  const run = (cwd: string, fail = '') => spawnSync(join(ps, 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    '$env:PATH = $env:MOCK_BIN; Get-Content -Raw -LiteralPath $env:BUILD_SCRIPT | Invoke-Expression',
  ], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: { ...process.env, PSModulePath: join(ps, 'Modules'), MOCK_BIN: bin, BUILD_SCRIPT: join(root, 'website/desktop.ps1'), CARGO_TARGET_DIR: '', FAIL_STEP: fail },
  });
  const failed = run(mkdtempSync(join(out, 'failure ')), 'web:install');
  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain('web:install');
  expect(failed.stdout).not.toContain('desktop:bridge');
  const cwd = mkdtempSync(join(out, 'success '));
  const built = run(cwd);
  expect({ status: built.status, error: built.stderr }).toEqual({ status: 0, error: '' });
  expect(built.stdout).toContain('Installer ready:');
  expect(built.stdout).toContain('Meshrooms_test_x64-setup.exe');
  expect(run(cwd).stderr).toContain('Already exists');
}, 35000);
