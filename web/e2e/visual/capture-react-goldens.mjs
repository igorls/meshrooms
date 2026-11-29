/**
 * Captures React visual goldens at all 15 reference sizes + key surfaces + ~42 computed-style
 * snapshots for the size ledger inside the pinned Playwright 1.65.1 Linux Docker container.
 *
 * Usage:
 *   1. Host starts coordinator on port P (`MESHROOMS_BROWSER_DIST_DIR=dist`) and passes P via env
 *      `MR_REACT_GOLDEN_PORT=P` (and optionally `MR_REACT_DAEMON_PORT=D` + `MR_REACT_DAEMON_TICKET=...`).
 *   2. Inside `mcr.microsoft.com/playwright:v1.65.1-noble`, this script runs a local 127.0.0.1:P
 *      HTTP/WS forwarder to the Docker host gateway on port P so Chromium sees a secure `127.0.0.1`
 *      origin with identical URLs/WebCrypto/WebLocks.
 */
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('/work/web/node_modules/playwright');

const port = Number(process.env.MR_REACT_GOLDEN_PORT || '4560');
const DEFAULT_DOCKER_GATEWAY = ['host', 'docker', 'internal'].join('.');
const upstreamHost = process.env.MR_REACT_UPSTREAM_HOST || DEFAULT_DOCKER_GATEWAY;
const outDir = resolve('/work/web/e2e/visual/__baseline__/react');
mkdirSync(outDir, { recursive: true });

function startLoopbackForwarder(listenPort, targetHost, targetPort) {
  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
    if (headers.origin) headers.origin = `http://127.0.0.1:${targetPort}`;
    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers,
      },
      proxyRes => {
        res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', err => {
      res.writeHead(502).end(String(err));
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(targetPort, targetHost, () => {
      const hdrs = Object.entries({ ...req.headers, host: `127.0.0.1:${targetPort}` })
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .join('\r\n');
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${hdrs}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  return new Promise((resolveSrv, rejectSrv) => {
    server.on('error', rejectSrv);
    server.listen(listenPort, '127.0.0.1', () => resolveSrv(server));
  });
}

const REFERENCE_SIZES = [
  { name: '1796', width: 1796, height: 900, mobile: false },
  { name: '1440', width: 1440, height: 900, mobile: false },
  { name: '1280', width: 1280, height: 900, mobile: false },
  { name: '1151', width: 1151, height: 900, mobile: false },
  { name: '1150', width: 1150, height: 900, mobile: false },
  { name: '1100', width: 1100, height: 900, mobile: false },
  { name: '900', width: 900, height: 900, mobile: false },
  { name: '761', width: 761, height: 900, mobile: false },
  { name: '760', width: 760, height: 900, mobile: true },
  { name: '700', width: 700, height: 900, mobile: true },
  { name: '640', width: 640, height: 900, mobile: true },
  { name: '600', width: 600, height: 900, mobile: true },
  { name: '390', width: 390, height: 844, mobile: true },
  { name: '360', width: 360, height: 740, mobile: true },
  { name: '844x390', width: 844, height: 390, mobile: true },
];

async function snap(page, filename) {
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
  });
  await page.waitForTimeout(150);
  await page.screenshot({
    path: join(outDir, filename),
    animations: 'disabled',
  });
}

async function captureComputedStyles(page, pointerKind) {
  return page.evaluate(kind => {
    const specs = [
      ['body', 'body'],
      ['rail', '.browser-rail'],
      ['rail-brand', '.browser-brand'],
      ['rail-toggle', '.browser-rail-toggle'],
      ['rail-nav-link', '.browser-room-nav a'],
      ['rail-self-card', '.browser-self'],
      ['room-header', '.browser-room-header'],
      ['room-title', '.browser-room-header h1'],
      ['room-subtitle', '.browser-room-sub-full'],
      ['header-decisions-btn', '.browser-room-actions button:has-text("Decisions")'],
      ['header-tasks-btn', '.browser-room-actions button:has-text("Tasks")'],
      ['header-details-btn', '.browser-room-actions button:has-text("Room details")'],
      ['header-invite-btn', '.browser-header-invite'],
      ['header-more-btn', '.browser-header-more'],
      ['day-divider', '.browser-day span'],
      ['message-article', 'article.browser-message'],
      ['message-avatar', 'article.browser-message .avatar'],
      ['message-author', 'article.browser-message header strong'],
      ['message-time', 'article.browser-message header time'],
      ['message-text', 'article.browser-message .message-text'],
      ['message-reply-btn', 'article.browser-message .browser-reply-button'],
      ['message-delete-btn', 'article.browser-message .browser-delete-button'],
      ['message-reaction-add', 'article.browser-message .browser-reaction-picker-toggle'],
      ['message-reaction-chip', 'article.browser-message .browser-reaction'],
      ['message-receipt', 'article.browser-message .browser-receipt'],
      ['composer-form', '.browser-composer'],
      ['composer-textarea', '.browser-composer textarea'],
      ['composer-send-btn', '.browser-composer .browser-send'],
      ['composer-attach-btn', '.browser-composer .browser-attach'],
      ['composer-add-btn', '.browser-composer .browser-compose-add'],
      ['connection-status', '.browser-connection'],
      ['details-aside', '#browser-room-details'],
      ['details-pane-switch', '.browser-pane-switch'],
      ['details-pane-tab', '.browser-pane-switch button'],
      ['details-sub-tab', '.browser-details-tabs button'],
      ['details-person-row', '.browser-person'],
      ['details-host-badge', '.browser-member-badge'],
      ['details-invite-btn', '.browser-details-invite-btn'],
      ['details-close-btn', '#browser-room-details .browser-close'],
      ['board-panel', '#task-board'],
      ['board-handle', '.board-handle'],
      ['invite-dialog', 'dialog.invite-dialog'],
      ['invite-lead', 'dialog.invite-dialog .invite-lead'],
      ['invite-tab', 'dialog.invite-dialog .invite-tab'],
      ['invite-cta', 'dialog.invite-dialog .invite-copy-inline, dialog.invite-dialog .invite-cta'],
    ];

    const findEl = sel => {
      if (sel.includes(':has-text(')) {
        const m = /^(.*):has-text\("([^"]+)"\)$/.exec(sel);
        if (m) {
          const candidates = Array.from(document.querySelectorAll(m[1]));
          return candidates.find(el => (el.textContent || '').includes(m[2])) || null;
        }
      }
      return document.querySelector(sel);
    };

    const results = [];
    for (const [name, selector] of specs) {
      const el = findEl(selector);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      results.push({
        name,
        pointer: kind,
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || null,
        widthPx: Math.round(rect.width * 100) / 100,
        heightPx: Math.round(rect.height * 100) / 100,
        minHeight: cs.minHeight,
        fontSize: cs.fontSize,
        lineHeight: cs.lineHeight,
        fontWeight: cs.fontWeight,
        padding: `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
        borderRadius: cs.borderRadius,
        color: cs.color,
        backgroundColor: cs.backgroundColor,
      });
    }
    return results;
  }, pointerKind);
}

const forwarder = await startLoopbackForwarder(port, upstreamHost, port);
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ headless: true });

try {
  // Desktop context (fine pointer)
  const hostCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    timezoneId: 'UTC',
    extraHTTPHeaders: { 'X-Real-IP': '198.51.100.10' },
  });
  const guestCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    timezoneId: 'UTC',
    extraHTTPHeaders: { 'X-Real-IP': '198.51.100.11' },
  });

  const host = await hostCtx.newPage();
  const guest = await guestCtx.newPage();

  // 1. Rooms home (desktop & mobile)
  await host.goto(`${origin}/rooms`);
  await host.getByLabel('Your name', { exact: true }).waitFor();
  await snap(host, 'home-1440x900.png');
  await host.setViewportSize({ width: 390, height: 844 });
  await snap(host, 'home-390x844.png');
  await host.setViewportSize({ width: 1440, height: 900 });

  // 2. Create room
  await host.getByLabel('Your name', { exact: true }).fill('Host');
  await host.getByLabel('Room name', { exact: true }).fill('Design review');
  await host.getByRole('button', { name: 'Create room', exact: true }).click();
  await host.waitForURL(/\/r\//);
  const roomUrl = host.url();

  // 3. Guest lobby (desktop & mobile)
  await guest.goto(roomUrl);
  await guest.getByLabel('Your name', { exact: true }).fill('Sam');
  await snap(guest, 'lobby-1440x900.png');
  await guest.getByRole('button', { name: 'Ask to join', exact: true }).click();
  await guest.getByText('Waiting for approval', { exact: true }).waitFor();
  await guest.setViewportSize({ width: 390, height: 844 });
  await snap(guest, 'lobby-waiting-390x844.png');
  await guest.setViewportSize({ width: 1440, height: 900 });

  // 4. Admit guest and mobilePage, then populate realistic conversation + reaction
  await host.getByRole('button', { name: 'Admit', exact: true }).click();
  await host.getByText('Connected to 1 other device', { exact: true }).waitFor();
  await guest.getByText('Connected to 1 other device', { exact: true }).waitFor();

  const mobileCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
    locale: 'en-US',
    timezoneId: 'UTC',
    extraHTTPHeaders: { 'X-Real-IP': '198.51.100.13' },
  });
  const mobilePage = await mobileCtx.newPage();
  await mobilePage.goto(roomUrl);
  await mobilePage.getByLabel('Your name', { exact: true }).fill('Phone');
  await mobilePage.getByRole('button', { name: 'Ask to join', exact: true }).click();
  await host.getByRole('button', { name: 'Admit', exact: true }).click();
  await host.getByText('Connected to 2 other devices', { exact: true }).waitFor({ timeout: 20_000 });
  await mobilePage.getByText('Connected to 2 other devices', { exact: true }).waitFor({ timeout: 20_000 });

  const sendMsg = async (p, text) => {
    await p.locator('.browser-composer').getByRole('combobox', { name: /^Message / }).fill(text);
    await p.getByRole('button', { name: 'Send', exact: true }).click();
  };

  await sendMsg(host, 'Starting design review for the baseline snapshot.');
  await guest.getByText('Starting design review for the baseline snapshot.', { exact: true }).waitFor();
  await mobilePage.getByText('Starting design review for the baseline snapshot.', { exact: true }).waitFor();
  await sendMsg(guest, '@Host confirmed — layout tokens and contrast check look sharp.');
  await host.getByText('@Host confirmed — layout tokens and contrast check look sharp.', { exact: true }).waitFor();
  await sendMsg(host, 'Here is a code sample:\n```ts\nexport const TOKEN_BASE = 16;\n```');
  await host.getByText('Stored on 2 of 2 devices', { exact: true }).first().waitFor();

  // Add a reaction on first message
  await host.locator('article.browser-message .browser-reaction-picker-toggle').first().click();
  await host.locator('.browser-reaction-picker button').first().click();
  await host.locator('article.browser-message .browser-reaction').first().waitFor();

  // 5. Capture all 15 reference sizes on room conversation (desktop sizes on host, mobile sizes on mobilePage)
  for (const sz of REFERENCE_SIZES.filter(s => !s.mobile)) {
    await host.setViewportSize({ width: sz.width, height: sz.height });
    await snap(host, `room-${sz.name}.png`);
  }
  await host.setViewportSize({ width: 1440, height: 900 });

  for (const sz of REFERENCE_SIZES.filter(s => s.mobile)) {
    await mobilePage.setViewportSize({ width: sz.width, height: sz.height });
    await snap(mobilePage, `room-${sz.name}.png`);
  }
  await mobilePage.setViewportSize({ width: 390, height: 844 });

  // 6. Side panels, task board, decisions, invite dialog, collapsed rail
  await host.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await snap(host, 'rail-collapsed-1440x900.png');
  await host.getByRole('button', { name: 'Expand sidebar', exact: true }).click();

  await host.getByRole('button', { name: 'Room details', exact: true }).click();
  await host.locator('#browser-room-details').waitFor({ state: 'visible' });
  await snap(host, 'details-members-1440x900.png');

  // Capture fine computed styles with details open first
  const fineStylesRoomAndDetails = await captureComputedStyles(host, 'fine');

  for (const tab of ['Shared', 'Rules', 'You']) {
    await host.locator('#browser-room-details').getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
    await snap(host, `details-${tab.toLowerCase()}-1440x900.png`);
  }
  await host.locator('#browser-room-details').getByRole('tab', { name: 'This work' }).click();
  await snap(host, 'work-pane-1440x900.png');
  await host.getByRole('button', { name: 'Close this work', exact: true }).click();

  // Task board + create a task
  await host.getByRole('button', { name: 'Tasks', exact: true }).click();
  await host.locator('#task-board').waitFor({ state: 'visible' });
  await snap(host, 'task-board-1440x900.png');
  const fineStylesBoard = await captureComputedStyles(host, 'fine');

  // Decisions
  await host.getByRole('button', { name: 'Decisions', exact: true }).click();
  await snap(host, 'decisions-1440x900.png');

  // Invite dialog (Person, Agent, My phone)
  await host.getByRole('button', { name: 'Invite', exact: true }).click();
  await host.locator('dialog.invite-dialog').waitFor({ state: 'visible' });
  await snap(host, 'invite-person-1440x900.png');
  const fineStylesInvite = await captureComputedStyles(host, 'fine');
  await host.locator('dialog.invite-dialog').getByRole('tab', { name: /An AI agent/i }).click();
  await snap(host, 'invite-agent-1440x900.png');
  await host.locator('dialog.invite-dialog').getByRole('tab', { name: /My phone/i }).click();
  await snap(host, 'invite-phone-1440x900.png');
  await host.locator('dialog.invite-dialog').getByRole('button', { name: 'Close', exact: true }).click();

  // Coarse pointer computed styles & mobile details/invite sheets
  const coarseBase = await captureComputedStyles(mobilePage, 'coarse');
  await mobilePage.getByRole('button', { name: 'Room actions', exact: true }).click();
  await mobilePage.getByRole('menuitem', { name: 'Room details', exact: true }).click();
  await snap(mobilePage, 'details-mobile-390x844.png');
  const coarseDetails = await captureComputedStyles(mobilePage, 'coarse');
  await mobilePage.getByRole('button', { name: 'Close room details', exact: true }).click();

  await mobilePage.setViewportSize({ width: 390, height: 667 });
  await mobilePage.getByRole('button', { name: 'Invite', exact: true }).click();
  await mobilePage.locator('dialog.invite-dialog').waitFor({ state: 'visible' });
  await snap(mobilePage, 'invite-mobile-390x667.png');
  const coarseInvite = await captureComputedStyles(mobilePage, 'coarse');

  // Merge deduplicated computed style entries (fine + coarse)
  const mergeByNameAndPointer = (lists) => {
    const seen = new Map();
    for (const list of lists) {
      for (const item of list) {
        const key = `${item.pointer}:${item.name}`;
        if (!seen.has(key)) seen.set(key, item);
      }
    }
    return [...seen.values()];
  };

  const stylesSnapshot = {
    schemaVersion: 1,
    ui: 'react',
    elements: mergeByNameAndPointer([
      fineStylesRoomAndDetails,
      fineStylesBoard,
      fineStylesInvite,
      coarseBase,
      coarseDetails,
      coarseInvite,
    ]),
  };

  writeFileSync(join(outDir, 'computed-styles.json'), `${JSON.stringify(stylesSnapshot, null, 2)}\n`, 'utf8');
  console.log(`Captured React goldens and ${stylesSnapshot.elements.length} computed-style snapshots to ${outDir}`);
} finally {
  await browser.close();
  forwarder.close();
}
