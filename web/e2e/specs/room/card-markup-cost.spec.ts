import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { ARTIFACT_FRAME_HEADERS, ARTIFACT_FRAME_HTML, ARTIFACT_FRAME_PATH } from '../../../../src/browser/artifact-frame';
import { buildCardDocument } from '../../../src/app/features/room/conversation/card/card-document';
import { CARD_MAX_WEIGHT, boundCardMarkup, isCardMarkupTooHeavy } from '../../../src/app/features/room/conversation/card/card-markup';

/**
 * How long a card's markup holds the page that shows it (#407).
 *
 * A card with no script still costs the page its time: the frame is laid out on the page's own thread. The page here
 * embeds the real shell and a real card document, and a timer in the page records the longest stretch it was kept
 * from running. Each card below is the heaviest of its kind that the limit in card-markup.ts lets through, at one
 * depth of nesting; the page must stay responsive. The kinds are the layouts found to cost most
 * when nested: in WebKit a grid or a column flex box inside another costs about 1.8 times more per level, which is
 * where the limit's own 1.8 comes from.
 *
 * Set CARD_COST_SWEEP="3000x8 3000x10" to measure plain sizes past the limit instead (elements x levels), which is how
 * the limit was chosen. Every measure is printed.
 */
const NONCE = 'c057'.repeat(12);
let server: Server;
let origin = '';
let srcdoc = '';

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === ARTIFACT_FRAME_PATH) {
      res.writeHead(200, ARTIFACT_FRAME_HEADERS);
      res.end(ARTIFACT_FRAME_HTML);
      return;
    }
    if (path === '/host.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        `(function(){var SRC=${JSON.stringify(srcdoc)};var f=document.createElement('iframe');` +
          `f.setAttribute('sandbox','allow-scripts');f.style.width='600px';f.style.height='400px';` +
          `window.__gap=0;window.__loads=0;window.__quiet=performance.now();var last=performance.now();` +
          // The longest gap between two runs of a timer, and when the page was last held for more than a moment.
          `setInterval(function(){var now=performance.now(),gap=now-last;if(gap>window.__gap)window.__gap=gap;if(gap>40)window.__quiet=now;last=now;},4);` +
          `f.addEventListener('load',function(){window.__loads++;});` +
          `window.addEventListener('message',function(e){if(e.source!==f.contentWindow)return;var d=e.data;` +
          `if(d&&d.type==='host-ready'&&e.ports[0])e.ports[0].postMessage({type:'render',srcdoc:SRC});});` +
          // The timer runs alone first, so what it records is the card and not the page's own start.
          `setTimeout(function(){window.__gap=0;window.__quiet=performance.now();document.body.appendChild(f);f.src=${JSON.stringify(ARTIFACT_FRAME_PATH)};},300);})();`
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>page</title></head><body><script src="/host.js"></script></body></html>');
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
});

test.afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

/** The longest the page was held, in milliseconds, while this card was shown. */
async function held(page: Page, html: string): Promise<number> {
  srcdoc = buildCardDocument({ html, nonce: NONCE, frame: 'card', themed: true, theme: 'light' });
  await page.goto(origin + '/');
  await page.waitForFunction(() => (window as unknown as { __loads: number }).__loads >= 2, undefined, { timeout: 20_000 });
  // Layout and paint come after the load, and in WebKit not at once: wait until the page has run freely for a while.
  const settle = Number(process.env['CARD_COST_SETTLE'] ?? 2500);
  await page.waitForFunction(ms => performance.now() - (window as unknown as { __quiet: number }).__quiet > ms, settle, { timeout: 30_000 });
  return page.evaluate(() => Math.round((window as unknown as { __gap: number }).__gap));
}

/** One chain: `levels` elements inside each other. */
type Chain = (levels: number) => string;
const chain =
  (open: string, close: string, perLevel = 1): Chain =>
  levels => {
    const n = Math.max(1, Math.floor(levels / perLevel));
    return open.repeat(n) + 'x' + close.repeat(n);
  };

const KINDS: Readonly<Record<string, Chain>> = {
  blocks: chain('<div>', '</div>'),
  flex: chain('<div style="display:flex;flex:1 1 auto;padding:1px">', '</div>'),
  columnFlex: chain('<div style="display:flex;flex-direction:column;height:90%;padding:1px">', '</div>'),
  grid: chain('<div style="display:grid;grid-template-columns:1fr auto;padding:1px">', '</div>'),
  inlineGrid: chain('<div style="display:inline-grid;grid-template-columns:auto 1fr;padding:1px">', '</div>'),
  themeGrid: chain('<div class="ui-grid">', '</div>'),
  inlineBlocks: chain('<span style="display:inline-block;padding:1px;border:1px solid">', '</span>'),
  floats: chain('<div style="float:left;padding:1px">', '</div>'),
  tables: chain('<table><tbody><tr><td>', '</td></tr></tbody></table>', 4),
  layers: chain('<div style="filter:blur(1px);opacity:.99;transform:translateZ(0);padding:1px">', '</div>'),
  svg: levels => `<svg viewBox="0 0 100 100">${chain('<g transform="translate(1)">', '</g>')(levels - 1)}</svg>`,
};

/** As many chains of this kind and depth as the limit lets through. */
function heaviest(kind: Chain, levels: number): string {
  const one = kind(levels);
  let low = 0;
  let high = 20_000;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (isCardMarkupTooHeavy(one.repeat(middle))) high = middle - 1;
    else low = middle;
  }
  return one.repeat(low);
}

const sweep = (process.env['CARD_COST_SWEEP'] ?? '').split(' ').filter(Boolean);

if (sweep.length === 0) {
  for (const [name, kind] of Object.entries(KINDS)) {
    for (const levels of [1, 4, 8, 12, 14]) {
      test(`a card of ${name} ${String(levels)} deep, at the limit, holds the page only briefly`, { tag: ['@documents', '@cross'] }, async ({ page, browserName }) => {
        const html = heaviest(kind, levels);
        // The card is one the app would show, and close to the most it would.
        expect(html.length).toBeGreaterThan(0);
        expect(isCardMarkupTooHeavy(html)).toBe(false);
        const size = boundCardMarkup(html);
        const ms = await held(page, html);
        console.log(`MEASURE ${browserName} ${name} levels=${String(levels)} elements=${String(size?.elements)} weight=${String(Math.round(size?.weight ?? 0))} of ${String(CARD_MAX_WEIGHT)} held=${String(ms)}ms`);
        // A tenth of a second is the aim; the bound here leaves room for a loaded machine.
        expect(ms).toBeLessThan(400);
      });
    }
  }

  // Single-child chains above exercise the original budget. Measure the extra layout cost
  // of sibling labels on a shared branch at the compact limit on the slowest layout types.
  for (const name of ['columnFlex', 'grid', 'inlineGrid']) {
    test(`compact card with shared ${name} wrappers stays responsive`, { tag: ['@documents', '@cross'] }, async ({ page, browserName }) => {
      const branch = KINDS[name](10).replace('>x<', '>' + '<span>x</span>'.repeat(4) + '<');
      const html = heaviest(() => branch, 11);
      const size = boundCardMarkup(html)!;
      expect(size.weight).toBeGreaterThan(CARD_MAX_WEIGHT);
      expect(isCardMarkupTooHeavy(html)).toBe(false);
      const ms = await held(page, html);
      console.log(`MEASURE ${browserName} compact ${name} weight=${Math.round(size.weight)} held=${ms}ms`);
      expect(ms).toBeLessThan(400);
    });
  }
}

// Plain sizes, past the limit: one test for each kind and size, so a card that brings the browser down costs one
// test and not the run.
for (const size of sweep) {
  const [elements, levels] = size.split('x').map(Number);
  for (const [name, kind] of Object.entries(KINDS)) {
    test(`measure: ${name} at ${size}`, { tag: ['@documents', '@cross'] }, async ({ page, browserName }) => {
      test.setTimeout(60_000);
      let ms = 'gone';
      try {
        ms = String(await held(page, kind(levels).repeat(Math.max(1, Math.floor(elements / levels)))));
      } finally {
        console.log(`MEASURE ${browserName} ${size} ${name} ${ms}`);
      }
    });
  }
}
