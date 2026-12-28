import { expect, test, type Page } from '@playwright/test';
import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { expectAtRest, expectNoHorizontalOverflow } from '../../fixtures/layout';
import { test as mrTest } from '../../fixtures/test';
import { BoardPage } from '../../pages/board.page';
import { ComposerPage } from '../../pages/composer.page';
import { DecisionsPage } from '../../pages/decisions.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { LobbyPage } from '../../pages/lobby.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { PhonePairingPageObject } from '../../pages/phone.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ShellPage } from '../../pages/shell.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { ThisWorkPage } from '../../pages/this-work.page';

async function assertControlsNotClipped(page: Page, scopeName: string): Promise<void> {
  await expectAtRest(page);
  const clipped = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const openDialogs = Array.from(document.querySelectorAll('dialog[open]'));
    const root: ParentNode = openDialogs.at(-1) ?? document;
    const controls = Array.from(
      root.querySelectorAll('button, [role="tab"], [role="combobox"], summary, a.mr-btn')
    );
    const issues: string[] = [];
    for (const el of controls) {
      if (el.closest('[inert], [hidden], [aria-hidden="true"], .sr-only')) continue;
      const closedDetails = el.closest('details:not([open])');
      if (closedDetails && !el.closest('summary')) continue;
      let srClipped = false;
      for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).clipPath === 'inset(50%)') {
          srClipped = true;
          break;
        }
      }
      if (srClipped) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;

      const label =
        el.getAttribute('aria-label') ||
        (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40) ||
        el.tagName.toLowerCase();

      // Controls outside explicit sideways scroll strips must remain inside the viewport width.
      const inHorizScroller = Boolean(
        el.closest('.mr-scroll-x, .mr-needs-you__chips, .mr-room-views, .mr-task-board__filters'),
      );
      if (!inHorizScroller && (r.left < -1 || r.right > vw + 1)) {
        issues.push(`offscreen-x (${Math.round(r.left)}..${Math.round(r.right)} vs ${vw}): ${label}`);
      }
      if (
        openDialogs.length > 0 &&
        r.bottom > vh + 2 &&
        !el.closest('.mr-dialog-body, .mr-person-invite__body, .mr-agent-invite__body, .mr-phone-pairing__body')
      ) {
        issues.push(`dialog-offscreen-y (${Math.round(r.bottom)} > ${vh}): ${label}`);
      }

      // Check internal text clipping for non-truncated buttons/tabs/combos.
      const allowsTruncate =
        el.classList.contains('mr-truncate') ||
        Boolean(el.querySelector('.mr-truncate')) ||
        cs.textOverflow === 'ellipsis';
      if (!allowsTruncate && (cs.overflowX === 'hidden' || cs.overflowX === 'clip')) {
        const htmlEl = el as HTMLElement;
        if (htmlEl.scrollWidth > htmlEl.clientWidth + 2) {
          issues.push(`clipped-text (scrollWidth=${htmlEl.scrollWidth} > clientWidth=${htmlEl.clientWidth}): ${label}`);
        }
      }
    }
    return issues;
  });
  expect(clipped, `Clipped controls on ${scopeName}`).toEqual([]);
}

const LONG_HOST_NAME = 'Alexandra Constantinopolitana Albuquerque-Smythe';
const LONG_GUEST_NAME = 'Bartholomew Maximilian von Habsburg-Lothringen';
const LONG_ROOM_TITLE = 'Cross-Functional Internationalization & Visual Hardening Workspace';
const LONG_TASK_TITLE =
  'Verify expanded pseudo-locale layout integrity across header, side pane, and compact sheets';
const LONG_AGENT_NAME = 'Hyperion-Autonomous-Verification-Agent';

mrTest.describe('M6 i18n expanded en-XA & long-strings layout hardening @F1 @F2 @F7 @F10 @F14 @F18 @F22 @F24 @F25 @F29 @F31 @mobile @i18n', () => {
  mrTest(
    'keeps zero horizontal overflow and zero control clipping under en-XA + long inputs across Home, Lobby, RoomHeader, Composer, SidePane, MeshDialog, InviteDialog, and /devices',
    async ({ page, people, relayCoordinator }, testInfo) => {
      mrTest.setTimeout(120_000);
      const isMobile = testInfo.project.name.includes('mobile');
      await page.addInitScript(() => {
        localStorage.setItem('meshrooms:locale', 'en-XA');
      });

      const guards = await attachGuards(page, relayCoordinator.origin);
      const guest = await people.create('Guest');
      await guest.page.addInitScript(() => {
        localStorage.setItem('meshrooms:locale', 'en-XA');
      });
      const guestGuards = await attachGuards(guest.page, relayCoordinator.origin);
      const agents = new AgentFactory();

      try {
        const home = new RoomsHomePage(page);
        const lobby = new LobbyPage(guest.page);
        const room = new RoomPageObject(page);
        const shell = new ShellPage(page);
        const composer = new ComposerPage(page);
        const pane = new SidePanePage(page);
        const work = new ThisWorkPage(page);
        const details = new RoomDetailsPage(page);
        const decisions = new DecisionsPage(page);
        const board = new BoardPage(page);
        const invite = new InviteDialogPageObject(page);
        const phone = new PhonePairingPageObject(page);
        const mesh = new MeshDialogPageObject(page);
        const devices = new DevicesPageObject(page);

        // 1. Home in en-XA
        await home.goto(relayCoordinator.origin);
        await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA');
        await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'Home');

        const roomId = await home.createRoom(LONG_HOST_NAME, LONG_ROOM_TITLE);
        await expect(room.title()).toHaveText(LONG_ROOM_TITLE);

        // 2. Lobby in en-XA (guest viewport matches host mobile/desktop)
        if (isMobile) {
          await guest.page.setViewportSize({ width: 390, height: 844 });
        }
        await guest.page.goto(`${relayCoordinator.origin}/r/${roomId}`);
        await expect(guest.page.locator('html')).toHaveAttribute('lang', 'en-XA');
        await expect(lobby.nameInput()).toBeVisible({ timeout: 15_000 });
        await expectNoHorizontalOverflow(guest.page);
        await assertControlsNotClipped(guest.page, 'Lobby');

        await lobby.requestJoin(LONG_GUEST_NAME);
        await expect(lobby.subheading()).toBeVisible({ timeout: 15_000 });
        await expectNoHorizontalOverflow(guest.page);
        await assertControlsNotClipped(guest.page, 'Lobby waiting');

        // 3. RoomHeader + Composer + Decision form in en-XA
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'RoomHeader + Composer');

        await composer.sendMessage(
          'Supercalifragilisticexpialidocious internationalization stress message with continuous_identifier_without_spaces_for_wrapping_verification_0123456789'
        );

        // Open decision form
        if (isMobile) {
          await composer.compactMenuTrigger().click();
          await composer.compactMenu().locator('[value="decide"]').click();
        } else {
          await composer.host().locator('.mr-composer__tool-btn[aria-expanded]').click();
        }
        await expect(composer.decisionForm()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'Composer decision form');
        await composer.decisionForm().locator('button[type="button"]').last().click();

        // 4. InviteDialog across both tabs, standalone PhoneDialog, + connect scripted agent
        await room.inviteButton().click();
        await expect(invite.dialog()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'InviteDialog Person');

        const tabs = invite.tabs().getByRole('tab');
        await tabs.nth(1).click();
        await expect(invite.agentPanel()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'InviteDialog Agent');

        const inviteText = await invite.createAgentInvite(LONG_AGENT_NAME);
        const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(inviteText);
        expect(match).toBeTruthy();
        await invite.close();
        await expect(invite.dialog()).toBeHidden();

        if (isMobile) {
          await room.actionsMenuTrigger().click();
        }
        await page.locator('[data-connect-phone]:visible').first().click();
        await expect(phone.dialog()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'PhoneDialog');
        await phone.close();
        await expect(phone.dialog()).toBeHidden();

        // Connect agent -> AgentStrip + MeshDialog
        const scripted = agents.create();
        await scripted.connect(match![0]);
        const meshReady = page
          .locator('mr-agent-strip button.mr-agent-strip__roster, mr-room-header button.mesh-toggle')
          .first();
        await expect
          .poll(
            async () => {
              const admit = room.requestRow(LONG_AGENT_NAME).locator('button.mr-room-requests__admit').first();
              if (await admit.isVisible().catch(() => false)) {
                await admit.click().catch(() => undefined);
              }
              return meshReady.isVisible();
            },
            { timeout: 15_000 },
          )
          .toBe(true);
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'Room with AgentStrip');

        // 5. MeshDialog
        await room.openMesh();
        await expect(mesh.dialog()).toBeVisible();
        await expect(mesh.nodes().first()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'MeshDialog');
        await mesh.nodes().first().click();
        await expect(mesh.detail()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'MeshDialog detail');
        await mesh.close();

        // 6. SidePane: Task Board -> This Work -> Room Details (Members/Shared/Rules/You) -> Decisions
        await room.openTasks();
        await expect(board.root()).toBeVisible();
        await board.newTaskInput().fill(LONG_TASK_TITLE);
        await board.addTaskButton().click();
        await expect(board.taskCard(LONG_TASK_TITLE)).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'TaskBoard');
        if (isMobile) {
          await room.closePanel();
        }

        await room.openThisWork();
        await expect(pane.workPanel()).toBeVisible();
        await expect(work.workRow(LONG_TASK_TITLE)).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'SidePane ThisWork');
        await work.workRow(LONG_TASK_TITLE).click();
        await expect(work.taskDetail()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'SidePane TaskDetail');

        if (isMobile) {
          await room.viewTab('details').click();
        } else {
          await pane.paneSwitch().getByRole('tab').nth(1).click();
        }
        await expect(details.root()).toBeVisible();
        const detailTabs = details.tabList().getByRole('tab');
        for (let i = 0; i < 4; i++) {
          await detailTabs.nth(i).click();
          await expectNoHorizontalOverflow(page);
          await assertControlsNotClipped(page, `RoomDetails tab ${i}`);
        }
        await room.closePanel();

        await room.openDecisions();
        await expect(decisions.panel()).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'Decisions');
        await room.closePanel();

        // Check SelfCard settings dialog on desktop
        if (!isMobile) {
          await shell.preferencesButton().click();
          await expect(page.locator('mr-settings-dialog')).toBeVisible();
          await expectNoHorizontalOverflow(page);
          await assertControlsNotClipped(page, 'SelfCard preferences');
          await page.keyboard.press('Escape');
        }

        // 7. /devices + EnrolDialog in en-XA
        await devices.goto(relayCoordinator.origin);
        await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA');
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, '/devices');
        await expectAccessible(page);

        await devices.main.locator('header button.mr-btn--primary').click();
        await expect(devices.enrolDialog).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await assertControlsNotClipped(page, 'EnrolDialog');
        await devices.enrolDialog.locator('button.mr-btn--close').click();

        await guards.assertClean();
        await guestGuards.assertClean();
      } finally {
        agents.stopAll();
      }
    }
  );
});
