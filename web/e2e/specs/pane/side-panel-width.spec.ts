import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import type { Page } from '@playwright/test';

/** Each page of the Work panel: its element, and the id the resize handle controls. */
const PANELS = [
  { name: 'tasks', host: 'mr-task-board', id: 'task-board' },
  { name: 'decisions', host: 'mr-decision-list', id: 'browser-decisions' },
  { name: 'documents', host: 'mr-documents-panel', id: 'browser-documents' },
  { name: 'home', host: 'mr-side-pane', id: 'browser-work' },
] as const;

type Panel = (typeof PANELS)[number];

async function open(page: Page, panel: Panel): Promise<void> {
  const room = new RoomPageObject(page);
  if (panel.name === 'home') await room.openWork();
  else await room.openSection(panel.name);
  await expect(page.locator(`#${panel.id}`)).toBeVisible({ timeout: 15_000 });
  // Measured once the panel's way in has finished: it eases in with a slight scale. Endless animations (the empty
  // documents' blinking caret) never finish, so they are left out.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(a => a.effect?.getTiming().iterations !== Infinity)
        .map(a => a.finished.catch(() => undefined))
    )
  );
}

async function widths(page: Page, panel: Panel): Promise<{ panel: number; conversation: number }> {
  return page.evaluate(
    host => ({
      panel: Math.round(document.querySelector(host)?.getBoundingClientRect().width ?? -1),
      conversation: Math.round(
        document.querySelector('.mr-room-workspace__conversation')?.getBoundingClientRect().width ?? -1
      ),
    }),
    panel.host
  );
}

/**
 * Beside the conversation, every side panel is one width, set with one handle: switching between them leaves the
 * conversation where it is, and the width set on one is the width of all. Below the side-by-side width each covers the
 * conversation the same way.
 */
test.describe('One side panel width @F22 @F24', () => {
  test('the panels share one width and one handle, kept across a switch and a reload, and the handle follows the window', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), 'side by side only on a wide screen');
    test.setTimeout(90_000);
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Panel Widths');
    await expect(room.title()).toHaveText('Panel Widths');
    const handle = page.locator('[mrResizeHandle]');

    // One width for all of them, and the conversation stays put between them.
    const seen: { panel: number; conversation: number }[] = [];
    for (const panel of PANELS) {
      await open(page, panel);
      await expect(handle).toHaveAttribute('aria-controls', panel.id);
      await expect(handle).toHaveAttribute('aria-label', 'Resize the side panel');
      // The line between them is the handle, along its whole height: the panel starts where the conversation ends, and
      // the handle leaves the conversation's scrollbar free.
      const edge = await handle.evaluate((el, host) => {
        const chat = document.querySelector('.mr-room-workspace__conversation')!.getBoundingClientRect();
        const beside = document.querySelector(host)!.getBoundingClientRect();
        const grip = el.getBoundingClientRect();
        return {
          gap: Math.round(beside.left - chat.right),
          overChat: Math.round(chat.right - grip.left),
          full: Math.abs(grip.height - beside.height) < 1,
        };
      }, panel.host);
      expect(edge.gap).toBe(0);
      expect(edge.overChat).toBeLessThanOrEqual(2);
      expect(edge.full).toBe(true);
      seen.push(await widths(page, panel));
    }
    for (const w of seen) {
      expect(w.panel).toBe(380);
      expect(w.conversation).toBe(seen[0].conversation);
    }

    // Resized from Decisions with the keyboard, the width holds for Tasks, and for the first page after a reload.
    const decisions = PANELS[1];
    await open(page, decisions);
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    const resized = (await widths(page, decisions)).panel;
    expect(Math.abs(resized - 380)).toBe(48);
    await expect(handle).toHaveAttribute('aria-valuenow', String(resized));
    await open(page, PANELS[0]);
    expect((await widths(page, PANELS[0])).panel).toBe(resized);
    await page.reload();
    await expect(room.title()).toHaveText('Panel Widths');
    await open(page, PANELS[3]);
    expect((await widths(page, PANELS[3])).panel).toBe(resized);

    // Dragged by the line itself, near its top and near its foot, in one panel and another.
    for (const [panel, part] of [
      [PANELS[3], 0.05],
      [PANELS[0], 0.95],
    ] as const) {
      await open(page, panel);
      const from = (await widths(page, panel)).panel;
      const box = (await page.locator(panel.host).boundingBox())!;
      const y = box.y + box.height * part;
      await page.mouse.move(box.x, y);
      await page.mouse.down();
      await page.mouse.move(box.x - 20, y, { steps: 4 });
      await page.mouse.move(box.x - 40, y, { steps: 4 });
      await page.mouse.up();
      expect(Math.abs((await widths(page, panel)).panel - from - 40)).toBeLessThanOrEqual(1);
    }
    await open(page, PANELS[3]);

    // At its widest, then with the window narrower: what the handle reports is what is drawn, and it moves at once.
    await handle.focus();
    await page.keyboard.press('End');
    await page.setViewportSize({ width: 1300, height: 900 });
    await expect
      .poll(async () => Number(await handle.getAttribute('aria-valuenow')))
      .toBe((await widths(page, PANELS[3])).panel);
    const before = (await widths(page, PANELS[3])).panel;
    await handle.focus();
    await page.keyboard.press('ArrowRight');
    expect((await widths(page, PANELS[3])).panel).not.toBe(before);

    await guards.assertClean();
  });

  test('below the side-by-side width every panel covers the conversation the same way', async ({
    page,
    coordinator,
  }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), 'the header buttons show from 761px');
    const guards = await attachGuards(page, coordinator.origin);
    await page.setViewportSize({ width: 1000, height: 800 });
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Covered');
    await expect(room.title()).toHaveText('Covered');
    const workspace = await page.locator('.mr-room-workspace').evaluate(el => Math.round(el.getBoundingClientRect().width));

    for (const panel of PANELS) {
      await open(page, panel);
      await expect(page.locator('.mr-room-workspace__conversation')).toBeHidden();
      expect((await widths(page, panel)).panel, panel.name).toBe(workspace);
      await room.workToggle().click();
      await expect(page.locator('.mr-room-workspace__conversation')).toBeVisible();
    }
    await guards.assertClean();
  });
});
