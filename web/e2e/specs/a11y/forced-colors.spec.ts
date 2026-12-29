import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

function parseRgb(color: string): readonly [number, number, number] | null {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(color);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  const toLin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2]);
}

function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

for (const scheme of ['dark', 'light'] as const) {
  test.describe(`M6 A11y forced-colors: active (${scheme}) @F1 @F7`, () => {
    test.use({ colorScheme: scheme });

    test('maintains >=4.5 contrast on Highlight buttons, hides gliders without backplate clash, and prevents header label truncation', async ({
      page,
      coordinator,
    }) => {
      test.setTimeout(45_000);
      await page.emulateMedia({ forcedColors: 'active', colorScheme: scheme });

      const guards = await attachGuards(page, coordinator.origin);
      const home = new RoomsHomePage(page);
      const room = new RoomPageObject(page);
      const composer = new ComposerPage(page);
      const transcript = new TranscriptPage(page);

      await home.goto(coordinator.origin);
      await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });

      await home.createRoom('Ada', 'Forced Colors Room');
      await expect(room.title()).toHaveText('Forced Colors Room');
      await composer.input().fill('Hello @Ada in forced colors');
      await expect(composer.sendButton()).toBeEnabled();
      await expect
        .poll(async () => {
          const enabledSend = await page.evaluate(() => {
            const sendBtn = document.querySelector('mr-composer button[type="submit"]') as HTMLElement | null;
            if (!sendBtn) return null;
            const cs = getComputedStyle(sendBtn);
            return {
              color: cs.color,
              backgroundColor: cs.backgroundColor,
              forcedColorAdjust: cs.forcedColorAdjust,
            };
          });
          if (!enabledSend || enabledSend.forcedColorAdjust !== 'none') return 0;
          return contrastRatio(parseRgb(enabledSend.color)!, parseRgb(enabledSend.backgroundColor)!);
        })
        .toBeGreaterThanOrEqual(4.5);

      await composer.sendButton().click();
      await expect(transcript.messageByText('Hello @Ada in forced colors')).toBeVisible();

      await room.openTasks();
      await expect(room.sidePanel()).toBeVisible();

      if (process.env['PW_FORCED_COLORS_SHOT']) {
        await page.screenshot({
          path: `${process.env['PW_FORCED_COLORS_SHOT']}/forced-colors-${scheme}-room.png`,
          fullPage: false,
        });
      }

      const roomAudit = await page.evaluate(() => {
        const inviteBtn = document.querySelector('mr-room-header .mr-btn--primary') as HTMLElement | null;
        const sendBtn = document.querySelector('mr-composer button[type="submit"]') as HTMLElement | null;
        const workBtn = document.querySelector('mr-room-header [data-room-work]') as HTMLElement | null;
        const mentionYou = document.querySelector('.mention.you') as HTMLElement | null;

        const styleOf = (el: HTMLElement | null) => {
          if (!el) return null;
          const cs = getComputedStyle(el);
          return {
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            forcedColorAdjust: cs.forcedColorAdjust,
            display: cs.display,
            outlineStyle: cs.outlineStyle,
            outlineWidth: cs.outlineWidth,
          };
        };

        return {
          matchesForcedColors: matchMedia('(forced-colors: active)').matches,
          invite: styleOf(inviteBtn),
          send: styleOf(sendBtn),
          workLabelTruncated: workBtn
            ? Array.from(workBtn.querySelectorAll('span')).some(s => s.scrollWidth > s.clientWidth + 1)
            : true,
          mentionYou: styleOf(mentionYou),
        };
      });

      expect(roomAudit.matchesForcedColors).toBe(true);
      expect(roomAudit.workLabelTruncated).toBe(false);

      for (const [name, sample] of [
        ['invite', roomAudit.invite],
        ['mentionYou', roomAudit.mentionYou],
      ] as const) {
        expect(sample, name).toBeTruthy();
        expect(sample!.forcedColorAdjust, `${name} forcedColorAdjust`).toBe('none');
        const fg = parseRgb(sample!.color);
        const bg = parseRgb(sample!.backgroundColor);
        expect(fg, `${name} fg`).toBeTruthy();
        expect(bg, `${name} bg`).toBeTruthy();
        expect(contrastRatio(fg!, bg!), `${name} contrast >= 4.5`).toBeGreaterThanOrEqual(4.5);
      }

      await expectAccessible(page);

      // The page shown in Room settings is marked without its background color, which this mode takes away
      await room.openSettings('rules');
      const settings = new RoomSettingsPageObject(page);
      // The tab that is not focused any more keeps the mark, and it is not the focus ring that is measured.
      await settings.closeButton().focus();
      const marks = await settings.tab('rules').evaluate(el => {
        const cs = getComputedStyle(el);
        return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
      });
      expect(marks.style).toBe('solid');
      expect(marks.width).toBeGreaterThanOrEqual(2);
      await expect(settings.tab('members')).toHaveCSS('outline-style', 'none');
      await expectAccessible(page);
      await settings.close();

      // Verify mr-segmented-toggle & mr-glider in Task Board
      await room.openTasks();
      await expect(page.locator('mr-task-board')).toBeVisible();
      await page.locator('mr-task-board input#task-title').fill('Forced colors task');
      await page.locator('mr-task-board form.mr-task-board__add button[type="submit"]').click();
      await expect(page.locator('mr-task-board mr-segmented-toggle')).toBeVisible();
      const segAudit = await page.evaluate(() => {
        const segGlider = document.querySelector('mr-task-board .mr-glider') as HTMLElement | null;
        const activeSeg = document.querySelector(
          'mr-task-board .mr-segmented-toggle__btn[aria-pressed="true"]'
        ) as HTMLElement | null;
        return {
          segGliderDisplay: segGlider ? getComputedStyle(segGlider).display : null,
          activeSegOutlineStyle: activeSeg ? getComputedStyle(activeSeg).outlineStyle : null,
          activeSegOutlineWidth: activeSeg ? getComputedStyle(activeSeg).outlineWidth : null,
        };
      });
      if (segAudit.segGliderDisplay !== null) {
        expect(segAudit.segGliderDisplay).toBe('none');
      }
      expect(segAudit.activeSegOutlineStyle).toBe('solid');
      expect(parseFloat(segAudit.activeSegOutlineWidth ?? '0')).toBeGreaterThanOrEqual(2);

      await guards.assertClean();
    });
  });
}
