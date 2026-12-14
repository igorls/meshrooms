import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import type { Page } from '@playwright/test';

/** Each side panel: the header button that opens it, its element, and the id the resize handle controls. */
const PANELS = [
  { name: 'tasks', host: 'mr-task-board', id: 'task-board' },
  { name: 'decisions', host: 'mr-decision-list', id: 'browser-decisions' },
  { name: 'documents', host: 'mr-documents-panel', id: 'browser-documents' },
  { name: 'details', host: 'mr-side-pane', id: 'browser-room-details' },
] as const;

type Panel = (typeof PANELS)[number];

async function open(page: Page, panel: Panel): Promise<void> {
  await page.locator(`button[aria-controls="${panel.id}"]`).click();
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

    // One width for all four, and the conversation stays put between them.
    const seen: { panel: number; conversation: number }[] = [];
    for (const panel of PANELS) {
      await open(page, panel);
      await expect(handle).toHaveAttribute('aria-controls', panel.id);
      await expect(handle).toHaveAttribute('aria-label', 'Resize the side panel');
      // The scroll thumb owns the last pixels of the conversation, even when drawn as an overlay.
      const gap = await handle.evaluate(el => {
        const chat = document.querySelector('.mr-room-workspace__conversation')!.getBoundingClientRect();
        const grip = el.getBoundingClientRect();
        return Math.max(grip.left - chat.right, chat.left - grip.right);
      });
      expect(gap).toBeGreaterThanOrEqual(4);
      seen.push(await widths(page, panel));
    }
    for (const w of seen) {
      expect(w.panel).toBe(380);
      expect(w.conversation).toBe(seen[0].conversation);
    }

    // Resized from Decisions with the keyboard, the width holds for Tasks, and for Room details after a reload.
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
      await page.locator(`button[aria-controls="${panel.id}"]`).click();
      await expect(page.locator('.mr-room-workspace__conversation')).toBeVisible();
    }
    await guards.assertClean();
  });
});
