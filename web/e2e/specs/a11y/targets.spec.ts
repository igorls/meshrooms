import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { expectAtRest, expectNoHorizontalOverflow, expectTouchTargets } from '../../fixtures/layout';
import { ComposerPage } from '../../pages/composer.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { ROOM_SETTINGS_TABS, RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

async function assertNoControlOverlap(page: import('@playwright/test').Page): Promise<void> {
  const overlaps = await page.evaluate(() => {
    const openDialogs = Array.from(document.querySelectorAll('dialog[open]'));
    const scope: ParentNode = openDialogs.at(-1) ?? document;
    const sidePane = openDialogs.length === 0 ? document.querySelector('.mr-room-workspace aside:not([hidden]), #browser-work:not([hidden])') : null;
    const sidePaneBox =
      sidePane && getComputedStyle(sidePane).position === 'fixed' ? sidePane.getBoundingClientRect() : null;
    const overlays: Array<{ el: Element; box: DOMRect }> = [];
    if (sidePaneBox && sidePaneBox.width > 0) overlays.push({ el: sidePane!, box: sidePaneBox });
    if (openDialogs.length === 0) {
      for (const pop of Array.from(document.querySelectorAll('.mr-popover-surface'))) {
        const cs = getComputedStyle(pop);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const box = pop.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) overlays.push({ el: pop, box });
      }
    }
    const isOccluded = (el: Element, r: DOMRect): boolean =>
      overlays.some(
        ({ el: ov, box }) =>
          !ov.contains(el) &&
          r.right > box.left &&
          r.left < box.right &&
          r.bottom > box.top &&
          r.top < box.bottom
      );
    const visibleRect = (el: Element): DOMRect | null => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      let left = r.left;
      let top = r.top;
      let right = r.right;
      let bottom = r.bottom;
      let parent = el.parentElement;
      while (parent && parent !== document.body && parent !== document.documentElement) {
        const pcs = getComputedStyle(parent);
        if (
          pcs.overflowX === 'auto' ||
          pcs.overflowX === 'scroll' ||
          pcs.overflowX === 'hidden' ||
          pcs.overflowY === 'auto' ||
          pcs.overflowY === 'scroll' ||
          pcs.overflowY === 'hidden'
        ) {
          const pr = parent.getBoundingClientRect();
          left = Math.max(left, pr.left);
          top = Math.max(top, pr.top);
          right = Math.min(right, pr.right);
          bottom = Math.min(bottom, pr.bottom);
          if (right <= left || bottom <= top) return null;
        }
        parent = parent.parentElement;
      }
      return new DOMRect(left, top, right - left, bottom - top);
    };
    const controls = Array.from(
      scope.querySelectorAll('button, [role="tab"], [role="combobox"]')
    )
      .map(el => ({ el, rect: visibleRect(el) }))
      .filter(({ el, rect }) => {
        if (!rect) return false;
        if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
        const closedDetails = el.closest('details:not([open])');
        if (closedDetails && !el.closest('summary')) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        return !isOccluded(el, rect);
      });
    const labelOf = (el: Element): string =>
      el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 18) || el.tagName.toLowerCase();
    const hits: string[] = [];
    for (let i = 0; i < controls.length; i++) {
      const a = controls[i].rect!;
      for (let j = i + 1; j < controls.length; j++) {
        if (controls[i].el.contains(controls[j].el) || controls[j].el.contains(controls[i].el)) continue;
        const b = controls[j].rect!;
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 2 && overlapY > 2) {
          hits.push(`${labelOf(controls[i].el)} vs ${labelOf(controls[j].el)}`);
        }
      }
    }
    return hits;
  });
  expect(overlaps, 'Overlapping interactive controls').toEqual([]);
}

test.describe('M6 A11y coarse touch targets >=44x44 & zero overlap @F1 @F2 @F7 @F10 @mobile @sizes', () => {
  test('every visible interactive control reaches 44x44 without overlap across Home, Room, SidePane, Mesh, Invite, and Devices', async ({
    page,
    relayCoordinator,
  }, testInfo) => {
    test.setTimeout(90_000);
    const isSizes = testInfo.project.name === 'chromium-sizes';
    if (isSizes) {
      await page.setViewportSize({ width: 390, height: 667 });
    }
    const isCoarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);

    const guards = await attachGuards(page, relayCoordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const composer = new ComposerPage(page);
    const transcript = new TranscriptPage(page);
    const settings = new RoomSettingsPageObject(page);
    const invite = new InviteDialogPageObject(page);
    const mesh = new MeshDialogPageObject(page);
    const devices = new DevicesPageObject(page);
    const agents = new AgentFactory();

    try {
      // 1. Home
      await home.goto(relayCoordinator.origin);
      await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await expectNoHorizontalOverflow(page);

      await home.createRoom('Ada', 'Targets Room');
      await expect(room.title()).toHaveText('Targets Room');

      // 2. Room transcript + composer + Find
      await composer.sendMessage('Touch target message');
      await expect(transcript.messageByText('Touch target message')).toBeVisible();
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);

      await transcript.openFind();
      await expect(transcript.findBar()).toBeVisible();
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await transcript.findCloseButton().click();

      // 3. Invite sheet (check action visibility even on 390x667)
      await room.inviteButton().click();
      await expect(invite.dialog()).toBeVisible();
      // Targets are measured at rest, once the sheet has finished arriving.
      await expectAtRest(page);
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await invite.selectTab(/AI agent|Agente/i);
      const link = await invite.createAgentInvite('TargetBot');
      const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(link);
      expect(match).toBeTruthy();
      await invite.close();

      // 4. Connect agent -> AgentStrip + MeshDialog sheet
      const scripted = agents.create();
      await scripted.connect(match![0]);
      const meshReady = room.agentHere();
      await expect
        .poll(
          async () => {
            const admit = room.admitButton().first();
            if (await admit.isVisible().catch(() => false)) {
              await admit.click().catch(() => undefined);
            }
            return meshReady.isVisible();
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      if (isCoarse) await expectTouchTargets(page, 44);

      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter(a => a.effect?.getTiming().iterations !== Infinity)
            .map(a => a.finished.catch(() => undefined))
        )
      );
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await mesh.close();

      // 5. The Work panel's pages, then those of Room settings
      await room.openWork();
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await room.openFiles();
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await room.closePanel();
      await room.openSettings();
      for (const tab of ROOM_SETTINGS_TABS) {
        await settings.show(tab);
        if (isCoarse) await expectTouchTargets(page, 44);
        await assertNoControlOverlap(page);
      }
      await settings.close();

      // 6. /devices + EnrolDialog sheet
      await devices.goto(relayCoordinator.origin);
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);

      await devices.openEnrolDialog();
      if (isCoarse) await expectTouchTargets(page, 44);
      await assertNoControlOverlap(page);
      await devices.enrolDialog.getByRole('button', { name: /Close/i }).click();

      if (isSizes) {
        await page.setViewportSize({ width: 360, height: 740 });
        await expectNoHorizontalOverflow(page);
      }

      await expectAccessible(page);
      await guards.assertClean();
    } finally {
      agents.stopAll();
    }
  });
});
