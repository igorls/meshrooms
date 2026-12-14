#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { uiManifestOf } from '../../server/local-ui';
import { analyzeSize } from './size-report';

export interface ShapeOptions {
  buildDir: string;
  outDir: string;
  publicDir: string;
  licensesOut: string;
  isE2e?: boolean;
  allowWasm?: boolean;
  allowRenderWorker?: boolean;
}

const STATIC_SITE_COLLISIONS = new Set([
  'manrope-LICENSE.txt',
  'manrope-latin.woff2',
  'mark.svg',
  'mark-light.svg',
]);

const ASSET_NAME_RE = /^[A-Za-z0-9._-]{1,200}$/;
const ALLOWED_EXT = new Set(['js', 'css', 'woff2', 'svg']);

/** KaTeX defines the same opening bracket both as MathML and as a TeX alias.
 * Ignore only these two definitions, so pseudo-localized strings in the very same chunk still fail. */
export function hasPseudoMarker(text: string, ext: string): boolean {
  if (!text.includes('\u27e6')) return false;
  if (ext !== 'js') return true;
  return text
    .replaceAll('\\\\mathopen{\\\\char`\u27e6}', '')
    .replaceAll('`\u27e6`,`\\\\llbracket`', '')
    .includes('\u27e6');
}

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) walkFiles(full, acc);
    else if (info.isFile()) acc.push(full);
  }
  return acc;
}

export function shapeOutput(options: ShapeOptions) {
  const { buildDir, outDir, publicDir, licensesOut } = options;
  const browserDir = existsSync(join(buildDir, 'browser')) ? join(buildDir, 'browser') : buildDir;
  if (!existsSync(join(browserDir, 'index.html'))) {
    throw new Error(`No built Angular index.html found in ${browserDir}`);
  }

  // 0. Empty target first
  rmSync(outDir, { recursive: true, force: true });
  const assetsOut = join(outDir, 'assets');
  mkdirSync(assetsOut, { recursive: true });

  // 1. Copy files flat into assets/ (excluding index.html and .map)
  const rawFiles = walkFiles(browserDir);
  for (const file of rawFiles) {
    const name = basename(file);
    if (file === join(browserDir, 'index.html')) continue;
    if (name.endsWith('.map')) {
      throw new Error(`Source map found in build output: ${file}`);
    }
    const dest = join(assetsOut, name);
    if (existsSync(dest)) {
      throw new Error(`Duplicate flattened asset name: ${name}`);
    }
    if (name.endsWith('.css')) {
      // 2b. Rewrite url(media/<name>) -> url(<name>)
      let css = readFileSync(file, 'utf8');
      css = css.replace(/url\((['"]?)(?:\.?\/)?media\/([^'")]+)\1\)/g, 'url($1$2$1)');
      writeFileSync(dest, css, 'utf8');
    } else {
      copyFileSync(file, dest);
    }
  }

  // 3. Hash public/favicon.svg -> favicon-<sha256-8>.svg
  const faviconSrc = join(publicDir, 'favicon.svg');
  if (!existsSync(faviconSrc)) {
    throw new Error(`Missing public/favicon.svg at ${faviconSrc}`);
  }
  const faviconBytes = readFileSync(faviconSrc);
  const faviconHash = createHash('sha256').update(faviconBytes).digest('hex').slice(0, 8);
  const faviconName = `favicon-${faviconHash}.svg`;
  writeFileSync(join(assetsOut, faviconName), faviconBytes);

  // 3b. Copy PWA manifest, service worker, and icon PNGs when present in publicDir
  for (const name of ['manifest.webmanifest', 'sw.js']) {
    const src = join(publicDir, name);
    if (existsSync(src)) {
      copyFileSync(src, join(outDir, name));
    }
  }
  const iconsSrc = join(publicDir, 'icons');
  if (existsSync(iconsSrc)) {
    const iconsOut = join(outDir, 'icons');
    mkdirSync(iconsOut, { recursive: true });
    for (const name of readdirSync(iconsSrc).sort()) {
      if (!name.endsWith('.png')) continue;
      copyFileSync(join(iconsSrc, name), join(iconsOut, name));
    }
  }

  // 2a. Rewrite index.html references and strip Angular's duplicate nonce attrs on <link>/<script>
  // so __MESHROOMS_CSP_NONCE__ appears once on <mr-root ngcspnonce="__MESHROOMS_CSP_NONCE__">.
  let html = readFileSync(join(browserDir, 'index.html'), 'utf8');
  html = html.replace(/<(link|script)\b([^>]*?)\s+nonce="__MESHROOMS_CSP_NONCE__"([^>]*)>/gi, '<$1$2$3>');
  html = html.replace(/(href|src)="([^"]+)"/g, (full, attr: string, ref: string) => {
    if (
      ref.startsWith('http://') ||
      ref.startsWith('https://') ||
      ref.startsWith('data:') ||
      ref.startsWith('#')
    ) {
      return full;
    }
    if (ref === 'favicon.svg' || ref === '/favicon.svg' || ref === './favicon.svg') {
      return `${attr}="/assets/${faviconName}"`;
    }
    const clean = ref.replace(/^\.?\//, '').replace(/^assets\//, '').replace(/^media\//, '');
    if (existsSync(join(assetsOut, clean))) {
      return `${attr}="/assets/${clean}"`;
    }
    return full;
  });
  writeFileSync(join(outDir, 'index.html'), html, 'utf8');

  // 4. Licenses
  const licenseCandidates = [
    join(buildDir, '3rdpartylicenses.txt'),
    join(browserDir, '3rdpartylicenses.txt'),
  ];
  const licenseSrc = licenseCandidates.find(p => existsSync(p));
  if (licenseSrc) {
    mkdirSync(resolve(licensesOut, '..'), { recursive: true });
    copyFileSync(licenseSrc, licensesOut);
    rmSync(join(assetsOut, '3rdpartylicenses.txt'), { force: true });
  }

  // 5. Gates
  const manifest = uiManifestOf(outDir);
  const allowedExt = new Set(ALLOWED_EXT);
  if (options.allowWasm) allowedExt.add('wasm');

  const assetNames = readdirSync(assetsOut).sort();
  if (!assetNames.some(n => n.endsWith('.js'))) {
    throw new Error('Gate failed: no .js file directly inside assets/');
  }

  for (const name of assetNames) {
    if (!ASSET_NAME_RE.test(name)) {
      throw new Error(`Gate failed: invalid asset name ${name}`);
    }
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
    if (!allowedExt.has(ext)) {
      throw new Error(`Gate failed: disallowed asset extension "${ext}" on ${name}`);
    }
    if (STATIC_SITE_COLLISIONS.has(name)) {
      throw new Error(`Gate failed: asset name collides with static site: ${name}`);
    }
    if (name.endsWith('.map')) {
      throw new Error(`Gate failed: .map file present: ${name}`);
    }
    if (!options.allowRenderWorker && /render[.-]worker/i.test(name)) {
      throw new Error(`Gate failed: renderer worker chunk present in production build before M10: ${name}`);
    }
    if (ext === 'css') {
      const cssText = readFileSync(join(assetsOut, name), 'utf8');
      if (/url\([^)]*data:/i.test(cssText)) {
        throw new Error(`Gate failed: data: URL found in CSS asset ${name} (inlined font or asset)`);
      }
    }
    if (!options.isE2e && (ext === 'js' || ext === 'css')) {
      const text = readFileSync(join(assetsOut, name), 'utf8');
      if (hasPseudoMarker(text, ext)) {
        throw new Error(`Gate failed: pseudo-locale marker \u27e6 found in production asset ${name}`);
      }
      if (!options.allowRenderWorker && ext === 'js' && text.includes('meshrooms-render')) {
        throw new Error(`Gate failed: renderer worker reference found in production asset ${name}`);
      }
    }
  }

  const finalHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
  const headMatches = finalHtml.match(/<head>/g) ?? [];
  if (headMatches.length !== 1) {
    throw new Error(`Gate failed: expected exactly 1 literal <head> in index.html, found ${headMatches.length}`);
  }
  const nonceMatches = finalHtml.match(/__MESHROOMS_CSP_NONCE__/g) ?? [];
  if (nonceMatches.length !== 1) {
    throw new Error(`Gate failed: expected exactly 1 __MESHROOMS_CSP_NONCE__ in index.html, found ${nonceMatches.length}`);
  }
  if (/<base\b/i.test(finalHtml)) {
    throw new Error('Gate failed: <base> tag is forbidden in index.html');
  }
  if (/<style\b/i.test(finalHtml)) {
    throw new Error('Gate failed: inline <style> element found in index.html');
  }
  for (const m of finalHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] || '';
    const body = (m[2] || '').trim();
    if (!/\bsrc\s*=/.test(attrs) || body.length > 0) {
      throw new Error('Gate failed: inline <script> found in index.html');
    }
  }
  if (/\son[a-z]+\s*=/i.test(finalHtml)) {
    throw new Error('Gate failed: inline on*= handler found in index.html');
  }
  if (/\sstyle\s*=/i.test(finalHtml)) {
    throw new Error('Gate failed: inline style= attribute found in index.html');
  }

  const size = analyzeSize(outDir);
  if (size.violations.length > 0) {
    throw new Error(`Gate failed: gzip budget exceeded:\n${size.violations.join('\n')}`);
  }

  return { manifest, size };
}

if (import.meta.main) {
  const webRoot = resolve(import.meta.dir, '..');
  const args = process.argv.slice(2);
  let outDir = join(webRoot, 'dist-served');
  let buildDir = join(webRoot, 'dist');
  let licensesOut = join(webRoot, 'dist-licenses', 'ui.txt');
  let isE2e = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--out' && args[i + 1]) outDir = resolve(args[++i]);
    else if (arg === '--build' && args[i + 1]) buildDir = resolve(args[++i]);
    else if ((arg === '--licenses-out' || arg === '--licenses') && args[i + 1]) licensesOut = resolve(args[++i]);
    else if (arg === '--e2e') isE2e = true;
    else if (!arg.startsWith('--')) outDir = resolve(arg);
  }

  const { manifest, size } = shapeOutput({
    buildDir,
    outDir,
    publicDir: join(webRoot, 'public'),
    licensesOut,
    isE2e,
  });

  console.log(
    `shape-output OK: ${Object.keys(manifest).length} files -> ${outDir} (initial JS ${(size.initialJsGzip / 1024).toFixed(1)} KB gzip, CSS ${(size.initialCssGzip / 1024).toFixed(1)} KB gzip)`
  );
}
