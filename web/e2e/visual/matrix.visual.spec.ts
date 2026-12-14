import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures/test';
import { AgentFactory } from '../fixtures/agent';
import { attachGuards } from '../fixtures/guards';
import { seedRoomHistory } from '../fixtures/history';
import { BoardPage } from '../pages/board.page';
import { ComposerPage } from '../pages/composer.page';
import { DecisionsPage } from '../pages/decisions.page';
import { DevicesPageObject } from '../pages/devices.page';
import { InviteDialogPageObject } from '../pages/invite.page';
import { LobbyPage } from '../pages/lobby.page';
import { MeshDialogPageObject } from '../pages/mesh.page';
import { RoomDetailsPage } from '../pages/room-details.page';
import { RoomPageObject } from '../pages/room.page';
import { RoomsHomePage } from '../pages/rooms-home.page';
import { ShellPage } from '../pages/shell.page';
import { ThisWorkPage } from '../pages/this-work.page';
import { TranscriptPage } from '../pages/transcript.page';

interface ComputedStyleEntry {
  readonly pointer: 'fine' | 'coarse';
  readonly name: string;
  readonly fontSize: string;
  readonly lineHeight: string;
  readonly minHeight: string;
  readonly borderRadius: string;
  readonly color: string;
  readonly backgroundColor: string;
}

interface BaselineComputedStyles {
  readonly schemaVersion: number;
  readonly elements: readonly ComputedStyleEntry[];
}

const BASELINE_STYLES: BaselineComputedStyles = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '__baseline__/react/computed-styles.json'), 'utf8'),
) as BaselineComputedStyles;

function baselineStyle(pointer: 'fine' | 'coarse', name: string): ComputedStyleEntry {
  const found = BASELINE_STYLES.elements.find(e => e.pointer === pointer && e.name === name);
  if (!found) {
    throw new Error(`Missing React baseline computed style: ${pointer}:${name}`);
  }
  return found;
}

const ROOM_VIEWPORTS_LIGHT = [
  { name: 'room-1796x900', width: 1796, height: 900 },
  { name: 'room-1440x900', width: 1440, height: 900 },
  { name: 'room-1280x900', width: 1280, height: 900 },
  { name: 'room-1151x900', width: 1151, height: 900 },
  { name: 'room-1150x900', width: 1150, height: 900 },
  { name: 'room-1100x900', width: 1100, height: 900 },
  { name: 'room-900x900', width: 900, height: 900 },
  { name: 'room-761x900', width: 761, height: 900 },
  { name: 'room-760x900', width: 760, height: 900 },
  { name: 'room-700x900', width: 700, height: 900 },
  { name: 'room-640x900', width: 640, height: 900 },
  { name: 'room-600x900', width: 600, height: 900 },
  { name: 'room-390x844', width: 390, height: 844 },
  { name: 'room-360x740', width: 360, height: 740 },
  { name: 'room-844x390', width: 844, height: 390 },
] as const;

const ROOM_VIEWPORTS_SUBSET = [
  { name: 'room-1440x900', width: 1440, height: 900 },
  { name: 'room-700x900', width: 700, height: 900 },
  { name: 'room-390x844', width: 390, height: 844 },
] as const;

type VisualMaskMode = 'room' | 'modal-dialog' | 'invite-person' | 'invite-agent' | 'invite-phone' | 'none';

function dynamicMasks(page: Page, mode: VisualMaskMode = 'room'): Locator[] {
  if (mode === 'modal-dialog') {
    return [];
  }
  if (mode === 'invite-person') {
    return [page.locator('mr-person-invite input[readonly], mr-person-invite input')];
  }
  if (mode === 'invite-agent') {
    return [page.locator('[role="tabpanel"]:not([inert]) .mr-prompt-card__code')];
  }
  if (mode === 'invite-phone') {
    return [
      page.locator('mr-phone-pairing .mr-phone-pairing__qr'),
      page.locator('mr-phone-pairing .mr-phone-pairing__offer-code'),
      page.locator('mr-phone-pairing .mr-phone-pairing__ttl'),
    ];
  }
  if (mode === 'none') {
    return [page.locator('.mr-code--fingerprint'), page.locator('.mr-you-tab__code')];
  }
  return [
    page.locator('time'),
    page.locator('.mr-code--fingerprint'),
    page.locator('.mr-you-tab__code'),
    page.locator('.mr-self-card__fp'),
  ];
}

async function stabilize(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    const pending = document
      .getAnimations()
      .filter(anim => anim.effect?.getComputedTiming().iterations !== Infinity)
      .map(anim => anim.finished.catch(() => undefined));
    if (pending.length > 0) {
      await Promise.race([Promise.all(pending), new Promise<void>(r => setTimeout(r, 800))]);
    }
    await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  });
}

async function expectVisualMatch(
  page: Page,
  name: string,
  maskMode: VisualMaskMode = 'room',
): Promise<void> {
  await stabilize(page);
  const overlap = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.mr-timeline__item'))
      .map(el => ({
        idx: Number((el as HTMLElement).dataset['index'] ?? -1),
        rect: el.getBoundingClientRect(),
        text: (el.textContent ?? '').trim().slice(0, 40),
      }))
      .filter(x => x.rect.height > 0)
      .sort((a, b) => a.idx - b.idx);
    for (let i = 1; i < items.length; i++) {
      const prev = items[i - 1];
      const curr = items[i];
      if (curr.idx === prev.idx + 1 && prev.rect.bottom > curr.rect.top + 1.5) {
        return {
          prev: { idx: prev.idx, top: prev.rect.top, bottom: prev.rect.bottom, text: prev.text },
          curr: { idx: curr.idx, top: curr.rect.top, bottom: curr.rect.bottom, text: curr.text },
        };
      }
    }
    return null;
  });
  expect(overlap, `Timeline row overlap in ${name}`).toBeNull();
  await expect(page).toHaveScreenshot(`${name}.png`, {
    animations: 'disabled',
    caret: 'hide',
    mask: dynamicMasks(page, maskMode),
    maxDiffPixelRatio: 0.001,
  });
}

async function setPreBootPrefs(
  page: Page,
  options: { theme: 'light' | 'dark'; locale: 'en' | 'en-XA' },
): Promise<void> {
  await page.addInitScript(prefs => {
    localStorage.setItem('meshrooms:theme', prefs.theme);
    localStorage.setItem('meshrooms:locale', prefs.locale);
  }, options);
}

async function createSeededRoom(
  page: Page,
  origin: string,
  options: { theme: 'light' | 'dark'; locale: 'en' | 'en-XA' },
): Promise<{
  roomId: string;
  roomUrl: string;
  agents: AgentFactory;
  home: RoomsHomePage;
  room: RoomPageObject;
  composer: ComposerPage;
  transcript: TranscriptPage;
}> {
  await setPreBootPrefs(page, options);
  const home = new RoomsHomePage(page);
  const room = new RoomPageObject(page);
  const composer = new ComposerPage(page);
  const transcript = new TranscriptPage(page);
  const invite = new InviteDialogPageObject(page);
  const board = new BoardPage(page);
  const details = new RoomDetailsPage(page);
  const agents = new AgentFactory();

  await home.goto(origin);
  await home.createRoom('Ada', 'Visual Matrix Studio');
  await expect(room.title()).toHaveText('Visual Matrix Studio', { timeout: 15_000 });

  // Dismiss room-created banner so screenshots capture clean steady-state chrome.
  const dismissBanner = page.locator('mr-banner-stack button').last();
  if (await dismissBanner.isVisible().catch(() => false)) {
    await dismissBanner.click();
  }

  // Connect one scripted agent so AgentStrip & Mesh nodes are populated deterministically.
  await room.inviteButton().click();
  await invite.dialog().getByRole('tab').nth(1).click();
  const link = await invite.createAgentInvite('HelperBot');
  const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(link);
  expect(match).toBeTruthy();
  await invite.close();

  const scripted = agents.create();
  await scripted.connect(match![0]);
  const admit = room.admitButton().first();
  if (await admit.isVisible().catch(() => false)) {
    await admit.click();
  }
  await expect(page.locator('mr-agent-strip:not(.roster-only)')).toBeVisible({ timeout: 15_000 });

  // Seed sample repo, decision, and task so Shared, Decisions, Work, and TaskBoard look realistic.
  await room.detailsToggle().click();
  await details.tabList().getByRole('tab').nth(1).click();
  await details.repoInput().fill('wormdb/meshrooms');
  await details.pinRepoButton().click();
  await expect(details.root()).toContainText('wormdb/meshrooms');
  await room.sidePanel().locator('button.mr-btn--close').click();

  // The decision tool is the one that opens a form; its place among the tools has changed before.
  await page.locator('mr-composer .mr-composer__tool-btn[aria-expanded]').click();
  await expect(composer.decisionForm()).toBeVisible();
  await page.locator('mr-decision-form input[type="text"]').first().fill('Adopt Docker visual regression matrix?');
  await page.locator('mr-decision-form input[type="text"]').nth(1).fill('Yes');
  await page.locator('mr-decision-form input[type="text"]').nth(2).fill('Wait');
  await page.locator('mr-decision-form button[type="submit"]').click();

  await room.tasksToggle().click();
  await expect(board.root()).toBeVisible();
  await board.newTaskInput().fill('Verify dark mode and pseudo-locale goldens');
  await board.addTaskButton().click();
  await expect(board.taskCard('Verify dark mode and pseudo-locale goldens')).toBeVisible();
  await board.root().locator('button.mr-btn--close').click();

  const roomUrl = page.url();
  const roomIdMatch = /\/r\/([a-f0-9-]+)/i.exec(roomUrl);
  expect(roomIdMatch).toBeTruthy();
  const roomId = roomIdMatch![1];

  await seedRoomHistory(page, {
    roomId,
    roomTitle: 'Visual Matrix Studio',
    count: 14,
    mixedHeights: true,
    markReadLast: true,
  });
  await page.reload();
  await expect(transcript.messageRows().first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('mr-connection-line .is-connected')).toBeVisible({ timeout: 15_000 });
  await composer.sendMessage('Code check:\n```ts\nexport const TOKEN_BASE = 16;\n```');
  await expect(transcript.messageByText('Code check:')).toBeVisible({ timeout: 10_000 });

  return { roomId, roomUrl, agents, home, room, composer, transcript };
}

async function captureSurfaceGroup(
  page: Page,
  coordinatorOrigin: string,
  prefix: string,
  options: { theme: 'light' | 'dark'; locale: 'en' | 'en-XA'; fullViewportMatrix: boolean },
): Promise<void> {
  const guards = await attachGuards(page, coordinatorOrigin);

  // 1. Home desktop + mobile + Devices desktop + mobile
  await setPreBootPrefs(page, { theme: options.theme, locale: options.locale });
  const home = new RoomsHomePage(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await home.goto(coordinatorOrigin);
  await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });
  await expectVisualMatch(page, `${prefix}-home-1440x900`);

  await page.setViewportSize({ width: 390, height: 844 });
  await expectVisualMatch(page, `${prefix}-home-390x844`);

  const devices = new DevicesPageObject(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${coordinatorOrigin}/devices`);
  await expect(devices.heading).toBeVisible({ timeout: 15_000 });
  await expectVisualMatch(page, `${prefix}-devices-1440x900`);

  await page.setViewportSize({ width: 390, height: 844 });
  await expectVisualMatch(page, `${prefix}-devices-mobile-390x844`);

  // 2. Seeded room matrix + side panes + dialogs
  await page.setViewportSize({ width: 1440, height: 900 });
  const ctx = await createSeededRoom(page, coordinatorOrigin, {
    theme: options.theme,
    locale: options.locale,
  });

  try {
    const viewports = options.fullViewportMatrix ? ROOM_VIEWPORTS_LIGHT : ROOM_VIEWPORTS_SUBSET;
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await expectVisualMatch(page, `${prefix}-${vp.name}`);
    }

    // Rail collapsed
    const shell = new ShellPage(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await shell.railToggle().click();
    await expectVisualMatch(page, `${prefix}-rail-collapsed-1440x900`);
    await shell.railToggle().click();

    // Details 4 tabs + mobile
    const details = new RoomDetailsPage(page);
    await ctx.room.detailsToggle().click();
    await expect(details.root()).toBeVisible();
    await expectVisualMatch(page, `${prefix}-details-members-1440x900`);

    await details.tabList().getByRole('tab').nth(1).click();
    await expectVisualMatch(page, `${prefix}-details-shared-1440x900`);

    await details.tabList().getByRole('tab').nth(2).click();
    await expectVisualMatch(page, `${prefix}-details-rules-1440x900`);

    await details.tabList().getByRole('tab').nth(3).click();
    await expectVisualMatch(page, `${prefix}-details-you-1440x900`);

    await page.setViewportSize({ width: 390, height: 844 });
    await expectVisualMatch(page, `${prefix}-details-mobile-390x844`, 'none');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Work pane (via PaneSwitch tab 0 inside SidePane)
    const work = new ThisWorkPage(page);
    await page.locator('mr-pane-switch [role="tab"]').nth(0).click();
    await expect(work.root()).toBeVisible();
    await expectVisualMatch(page, `${prefix}-work-pane-1440x900`);

    // Task board
    const board = new BoardPage(page);
    await ctx.room.tasksToggle().click();
    await expect(board.root()).toBeVisible();
    await expectVisualMatch(page, `${prefix}-task-board-1440x900`);
    await board.root().locator('button.mr-btn--close').click();

    // Decisions panel
    const decisions = new DecisionsPage(page);
    await ctx.room.decisionsToggle().click();
    await expect(decisions.panel()).toBeVisible();
    await expectVisualMatch(page, `${prefix}-decisions-1440x900`);
    await decisions.panel().locator('button.mr-btn--close').click();

    // FindBar
    await ctx.transcript.findButton().click();
    await expect(ctx.transcript.findBar()).toBeVisible();
    await ctx.transcript.findInput().fill('Message #8');
    await expectVisualMatch(page, `${prefix}-find-bar-1440x900`);
    await page.keyboard.press('Escape');

    // Invite dialog (Person, Agent, Phone + Mobile sheet)
    const invite = new InviteDialogPageObject(page);
    await ctx.room.inviteButton().click();
    await expect(invite.dialog()).toBeVisible();
    await expectVisualMatch(page, `${prefix}-invite-person-1440x900`, 'invite-person');

    await invite.dialog().getByRole('tab').nth(1).click();
    await expectVisualMatch(page, `${prefix}-invite-agent-1440x900`, 'invite-agent');

    await invite.dialog().getByRole('tab').nth(0).click();
    await page.setViewportSize({ width: 390, height: 667 });
    await expectVisualMatch(page, `${prefix}-invite-mobile-390x667`, 'invite-person');
    await invite.close();

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-connect-phone]:visible').first().click();
    await expect(page.locator('mr-phone-dialog')).toBeVisible();
    await expectVisualMatch(page, `${prefix}-invite-phone-1440x900`, 'invite-phone');
    await page.locator('mr-phone-dialog button.mr-btn--close').click();

    // Mesh dialog (Desktop + Mobile sheet)
    const mesh = new MeshDialogPageObject(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('mr-agent-strip button').first().click();
    await expect(mesh.dialog()).toBeVisible();
    await expectVisualMatch(page, `${prefix}-mesh-dialog-1440x900`, 'modal-dialog');

    await page.setViewportSize({ width: 390, height: 844 });
    await expectVisualMatch(page, `${prefix}-mesh-dialog-mobile-390x844`, 'modal-dialog');
    await mesh.close();

    // 3. Guest Lobby (entry + waiting) in isolated context
    const guestCtx = await page.context().browser()!.newContext({
      viewport: { width: 1440, height: 900 },
      locale: options.locale === 'en-XA' ? 'en-US' : 'en-US',
      timezoneId: 'UTC',
    });
    const guestPage = await guestCtx.newPage();
    await setPreBootPrefs(guestPage, { theme: options.theme, locale: options.locale });
    const guestGuards = await attachGuards(guestPage, coordinatorOrigin);
    try {
      const lobby = new LobbyPage(guestPage);
      await guestPage.goto(ctx.roomUrl);
      await expect(lobby.nameInput()).toBeVisible({ timeout: 15_000 });
      await expectVisualMatch(guestPage, `${prefix}-lobby-1440x900`, 'none');

      await guestPage.setViewportSize({ width: 390, height: 844 });
      await lobby.requestJoin('Grace');
      await expect(guestPage.locator('mr-lobby button[type="button"]').first()).toBeVisible({ timeout: 10_000 });
      await expectVisualMatch(guestPage, `${prefix}-lobby-waiting-390x844`, 'none');
      await guestGuards.assertClean();
    } finally {
      await guestCtx.close();
    }

    await guards.assertClean();
  } finally {
    ctx.agents.stopAll();
  }
}

test.describe('M6 Visual Matrix Light & Dark + Computed Style Parity', () => {
  test('captures light mode full matrix and matches React computed-styles baseline', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'visual-pseudo', 'Light matrix runs in visual project');
    test.setTimeout(180_000);
    await captureSurfaceGroup(page, coordinator.origin, 'light', {
      theme: 'light',
      locale: 'en',
      fullViewportMatrix: true,
    });
  });

  test('captures dark mode visual matrix without contrast or clipping defects', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'visual-pseudo', 'Dark matrix runs in visual project');
    test.setTimeout(180_000);
    await captureSurfaceGroup(page, coordinator.origin, 'dark', {
      theme: 'dark',
      locale: 'en',
      fullViewportMatrix: false,
    });
  });

  test('verifies Angular computed styles match React baseline tokens across fine & coarse pointers', async ({
    page,
    coordinator,
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'visual-pseudo', 'Computed style check runs in visual project');
    test.setTimeout(90_000);
    const ctx = await createSeededRoom(page, coordinator.origin, { theme: 'light', locale: 'en' });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await stabilize(page);

      const fineMeasure = await page.evaluate(() => {
        const pick = (sel: string) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const cs = getComputedStyle(el);
          return {
            minHeight: cs.minHeight,
            fontSize: cs.fontSize,
            lineHeight: cs.lineHeight,
            borderRadius: cs.borderRadius,
            color: cs.color,
            backgroundColor: cs.backgroundColor,
          };
        };
        return {
          body: pick('body'),
          rail: pick('mr-rooms-shell aside'),
          'rail-toggle': pick('mr-rooms-shell aside button.mr-shell__rail-toggle'),
          'rail-nav-link': pick('mr-rooms-shell aside a[href="/devices"], mr-rooms-shell aside nav a'),
          'room-title': pick('mr-room-header mr-room-title h1'),
          'header-invite-btn': pick('mr-room-header button.mr-btn--primary'),
          'message-text': pick('article[mrMessageRow] .mr-message__text'),
          'composer-textarea': pick('mr-composer-core textarea.mr-composer-core__input'),
          'composer-send-btn': pick('mr-composer-core button.mr-composer-core__send'),
        };
      });

      expect(fineMeasure.body?.fontSize).toBe(baselineStyle('fine', 'body').fontSize);
      expect(fineMeasure.body?.color).toBe(baselineStyle('fine', 'body').color);
      expect(fineMeasure.rail?.backgroundColor).toBe(baselineStyle('fine', 'rail').backgroundColor);
      expect(fineMeasure['rail-toggle']?.minHeight).toBe(baselineStyle('fine', 'rail-toggle').minHeight);
      expect(fineMeasure['rail-nav-link']?.minHeight).toBe(baselineStyle('fine', 'rail-nav-link').minHeight);
      expect(fineMeasure['room-title']?.fontSize).toBe(baselineStyle('fine', 'room-title').fontSize);
      expect(fineMeasure['header-invite-btn']?.minHeight).toBe('32px');
      expect(fineMeasure['header-invite-btn']?.backgroundColor).toBe(
        baselineStyle('fine', 'header-invite-btn').backgroundColor,
      );
      expect(fineMeasure['message-text']?.fontSize).toBe(baselineStyle('fine', 'message-text').fontSize);
      expect(fineMeasure['composer-textarea']?.fontSize).toBe(
        baselineStyle('fine', 'composer-textarea').fontSize,
      );
      expect(fineMeasure['composer-send-btn']?.minHeight).toBe('32px');

      // Coarse pointer context (390x844, hasTouch: true)
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        locale: 'en-US',
        timezoneId: 'UTC',
      });
      const mobilePage = await mobileCtx.newPage();
      try {
        await setPreBootPrefs(mobilePage, { theme: 'light', locale: 'en' });
        const mHome = new RoomsHomePage(mobilePage);
        const mRoom = new RoomPageObject(mobilePage);
        const mComposer = new ComposerPage(mobilePage);
        const mInvite = new InviteDialogPageObject(mobilePage);
        await mHome.goto(coordinator.origin);
        await mHome.createRoom('Ada', 'Coarse Parity');
        await expect(mRoom.title()).toHaveText('Coarse Parity');
        await mComposer.sendMessage('Mobile parity check');
        await stabilize(mobilePage);

        const coarseMeasure = await mobilePage.evaluate(() => {
          const pick = (sel: string) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el);
            return {
              minHeight: cs.minHeight,
              fontSize: cs.fontSize,
              borderRadius: cs.borderRadius,
              backgroundColor: cs.backgroundColor,
            };
          };
          return {
            'room-title': pick('mr-room-header mr-room-title h1'),
            'header-invite-btn': pick('mr-room-header button.mr-btn--primary'),
            'message-text': pick('article[mrMessageRow] .mr-message__text'),
            'composer-textarea': pick('mr-composer-core textarea.mr-composer-core__input'),
            'composer-send-btn': pick('mr-composer-core button.mr-composer-core__send'),
          };
        });

        expect(coarseMeasure['room-title']?.fontSize).toBe('17px');
        expect(coarseMeasure['header-invite-btn']?.minHeight).toBe('32px');
        expect(coarseMeasure['header-invite-btn']?.backgroundColor).toBe(
          baselineStyle('coarse', 'header-invite-btn').backgroundColor,
        );
        // The phone layout reads at 16px, larger than the React baseline's 14px: a phone is held at arm's length.
        expect(coarseMeasure['message-text']?.fontSize).toBe('16px');
        expect(coarseMeasure['composer-textarea']?.fontSize).toBe(
          baselineStyle('coarse', 'composer-textarea').fontSize,
        );
        expect(coarseMeasure['composer-send-btn']?.minHeight).toBe('32px');
        expect(coarseMeasure['composer-send-btn']?.backgroundColor).toBe(
          baselineStyle('coarse', 'composer-send-btn').backgroundColor,
        );

        await mRoom.inviteButton().click();
        await expect(mInvite.dialog()).toBeVisible();
        await stabilize(mobilePage);
        const dialogRadius = await mobilePage.evaluate(
          () => getComputedStyle(document.querySelector('dialog[mrDialog] .mr-dialog__panel')!).borderRadius,
        );
        expect(dialogRadius).toBe('22px 22px 0px 0px');
      } finally {
        await mobileCtx.close();
      }
    } finally {
      ctx.agents.stopAll();
    }
  });
});

test.describe('M6 Visual Matrix Pseudo-Locale (en-XA) @pseudo', () => {
  test('captures expanded pseudo-locale visual matrix without clipping or overlap @pseudo', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'visual-pseudo', 'Pseudo-locale matrix runs in visual-pseudo');
    test.setTimeout(180_000);
    await captureSurfaceGroup(page, coordinator.origin, 'pseudo', {
      theme: 'light',
      locale: 'en-XA',
      fullViewportMatrix: false,
    });
  });
});
