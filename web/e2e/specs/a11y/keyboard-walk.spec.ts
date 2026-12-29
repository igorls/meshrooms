import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { BoardPage } from '../../pages/board.page';
import { ComposerPage } from '../../pages/composer.page';
import { DecisionsPage } from '../../pages/decisions.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { LobbyPage } from '../../pages/lobby.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { TranscriptPage } from '../../pages/transcript.page';

async function tabWalkAndVerifyVisibleFocus(
  page: import('@playwright/test').Page,
  maxSteps: number,
  containerSelector?: string
): Promise<number> {
  const visited = new Set<string>();
  for (let i = 0; i < maxSteps; i++) {
    await page.keyboard.press('Tab');
    const state = await page.evaluate((sel) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body || el === document.documentElement) {
        return { stopped: true, inside: true, hasFocusRing: true, id: 'body' };
      }
      const inside = sel ? Boolean(el.closest(sel)) : true;
      const cs = getComputedStyle(el);
      const hasOutline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
      const hasShadow = cs.boxShadow !== 'none' && cs.boxShadow !== '';
      const isCompositeTextFocus =
        el.tagName === 'TEXTAREA' && Boolean(el.closest('.mr-composer-core__form'));
      const isHeadingFocus = el.getAttribute('tabindex') === '-1';
      return {
        stopped: false,
        inside,
        hasFocusRing: hasOutline || hasShadow || isCompositeTextFocus || isHeadingFocus,
        id: `${el.tagName}:${el.className}:${el.textContent?.trim().slice(0, 20) ?? ''}`,
      };
    }, containerSelector ?? null);

    expect(state.hasFocusRing, `Missing visible focus indicator at ${state.id}`).toBe(true);
    if (containerSelector && !state.inside) break;
    if (state.stopped) break;
    if (visited.has(state.id) && i > 4) break;
    visited.add(state.id);
  }
  return visited.size;
}

test.describe('M6 A11y keyboard walk across all surfaces @F1 @F2 @F7 @F10 @F18 @F22', () => {
  test('walks Home, Lobby, Room header/conversation/find/composer, the Work panel, Room settings, Mesh, Invite, and /devices with zero traps and focus restoration', async ({
    page,
    people,
    relayCoordinator,
  }) => {
    test.setTimeout(90_000);
    const guards = await attachGuards(page, relayCoordinator.origin);
    const guest = await people.create('Guest');
    const guestGuards = await attachGuards(guest.page, relayCoordinator.origin);
    const agents = new AgentFactory();

    try {
      const home = new RoomsHomePage(page);
      const room = new RoomPageObject(page);
      const transcript = new TranscriptPage(page);
      const composer = new ComposerPage(page);
      const pane = new SidePanePage(page);
      const settings = new RoomSettingsPageObject(page);
      const board = new BoardPage(page);
      const decisions = new DecisionsPage(page);
      const invite = new InviteDialogPageObject(page);
      const mesh = new MeshDialogPageObject(page);
      const devices = new DevicesPageObject(page);

      // 1. Home keyboard walk + custom mr-select keyboard navigation
      await home.goto(relayCoordinator.origin);
      await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });
      // The caret waits in the first question; the walk starts from the top of the page.
      await expect(home.nameInput()).toBeFocused();
      await page.locator('a[href="#browser-main"]').focus();
      const homeStops = await tabWalkAndVerifyVisibleFocus(page, 14);
      // The brand, Settings, the question and its button: the page asks one thing.
      expect(homeStops).toBeGreaterThanOrEqual(4);
      // Passing through an empty question is not answering it.
      await expect(home.nameInput()).not.toHaveAttribute('aria-invalid', 'true');

      // Appearance is in Settings.
      await home.settingsButton().click();
      const themeCombo = page.locator('mr-theme-picker').getByRole('combobox').first();
      await themeCombo.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('listbox')).toBeVisible();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await expect(themeCombo).toBeFocused();
      await page.locator('mr-settings-dialog').getByRole('button', { name: 'Close' }).click();
      await expect(page.locator('mr-settings-dialog')).toBeHidden();

      const roomId = await home.createRoom('Ada', 'Keyboard Room');
      await expect(room.title()).toHaveText('Keyboard Room');

      // 2. Lobby keyboard walk in guest context
      const lobby = new LobbyPage(guest.page);
      await guest.page.goto(`${relayCoordinator.origin}/r/${roomId}`);
      await expect(lobby.nameInput()).toBeVisible({ timeout: 15_000 });
      const lobbyStops = await tabWalkAndVerifyVisibleFocus(guest.page, 10);
      expect(lobbyStops).toBeGreaterThanOrEqual(3);

      // 3. Seed room content: message, decision, task, and scripted agent for Mesh
      await composer.sendMessage('Keyboard walk message alpha');
      await expect(transcript.messageByText('Keyboard walk message alpha')).toBeVisible();

      await room.openTasks();
      await board.newTaskInput().fill('Keyboard walk task');
      await board.addTaskButton().click();
      await expect(board.taskCard('Keyboard walk task')).toBeVisible();
      await board.closeButton().click();
      await expect(room.workToggle()).toBeFocused();

      await composer.decideButton().click();
      await expect(composer.decisionForm()).toBeVisible();
      const decisionInputs = composer.decisionForm().locator('input[type="text"]');
      await decisionInputs.nth(0).fill('Keep keyboard focus?');
      await decisionInputs.nth(1).fill('Yes');
      await decisionInputs.nth(2).fill('No');
      await composer.decisionForm().locator('button[type="submit"]').click();
      await expect(transcript.decisionByQuestion('Keep keyboard focus?')).toBeVisible({ timeout: 10_000 });

      // Connect scripted agent via InviteDialog and check Invite keyboard tabs + Escape focus restore
      await room.inviteButton().focus();
      await page.keyboard.press('Enter');
      await expect(invite.dialog()).toBeVisible();
      await invite.tabs().getByRole('tab').first().focus();
      await page.keyboard.press('ArrowRight');
      await expect(invite.agentPanel()).toBeVisible();
      const agentLink = await invite.createAgentInvite('HelperBot');
      const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(agentLink);
      expect(match).toBeTruthy();

      await page.keyboard.press('Escape');
      await expect(invite.dialog()).toHaveCount(0);
      await expect(room.inviteButton()).toBeFocused();

      const scripted = agents.create();
      await scripted.connect(match![0]);
      const admit = room.admitButton().first();
      await expect.poll(async () => {
        if (scripted.status().admitted) return true;
        if (await admit.isVisible()) await admit.click();
        return false;
      }, { timeout: 20_000 }).toBe(true);
      await page.mouse.move(0, 0);
      await expect(page.locator('mr-agent-strip')).toBeVisible({ timeout: 15_000 });

      // 4. Find bar keyboard open + Escape focus restoration
      await transcript.findButton().focus();
      await page.keyboard.press('Enter');
      await expect(transcript.findBar()).toBeVisible();
      await expect(transcript.findInput()).toBeFocused();
      await page.keyboard.type('alpha');
      await expect(transcript.findInput()).toHaveValue('alpha');
      // A visible tooltip receives Escape first. Exercise the Find bar after the previous trigger has lost focus.
      await expect(page.locator('mr-tooltip-bubble')).toHaveCount(0);
      await expect(transcript.findInput()).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(transcript.findBar()).toBeHidden();
      await expect(transcript.findButton()).toBeFocused();

      // 5. Room header -> Work by keyboard: a section, the arrow back to the first page, and Escape to the button
      await room.workToggle().focus();
      await page.keyboard.press('Enter');
      await expect(pane.home()).toBeVisible();
      await pane.sectionRow('decisions').focus();
      await page.keyboard.press('Enter');
      await expect(decisions.panel()).toBeVisible();
      await expect(room.sectionsMenuTrigger()).toContainText('Decisions');
      // The title lists the sections; Escape closes that list and leaves the panel.
      await room.sectionsMenuTrigger().focus();
      await page.keyboard.press('Enter');
      await expect(room.actionsMenu()).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(room.actionsMenu()).toBeHidden();
      await expect(decisions.panel()).toBeVisible();
      await decisions.panel().locator('[data-work-back]').focus();
      await page.keyboard.press('Enter');
      await expect(pane.home()).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(room.sidePanel()).toBeHidden();
      await expect(room.workToggle()).toBeFocused();

      // 6. Room settings by keyboard: Members opens on its page, the arrows walk the pages, Escape returns the focus
      await room.membersButton().focus();
      await page.keyboard.press('Enter');
      await expect(settings.tab('members')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(settings.tab('notifications')).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('ArrowDown');
      await expect(settings.tab('rules')).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('End');
      await expect(settings.tab('you')).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('Home');
      await expect(settings.tab('general')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(settings.root()).toHaveCount(0);
      await expect(room.membersButton()).toBeFocused();

      // 7. MeshDialog keyboard open -> first node focus -> Escape returns to the header's menu button
      await room.actionsMenuTrigger().focus();
      await page.keyboard.press('Enter');
      const meshItem = room.actionsMenu().locator('button[value="mesh"]');
      for (let i = 0; i < 8 && !(await meshItem.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press('ArrowDown');
      await expect(meshItem).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(mesh.dialog()).toBeVisible();
      await expect(mesh.nodes().first()).toBeFocused();
      // The menu is on its way out for a moment more, and would take Escape.
      await expect(room.actionsMenu()).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(mesh.dialog()).toHaveCount(0);
      await expect(room.actionsMenuTrigger()).toBeFocused();

      await expectAccessible(page);

      // 8. /devices keyboard walk + EnrolDialog Escape focus restore
      await devices.goto(relayCoordinator.origin);
      const devicesStops = await tabWalkAndVerifyVisibleFocus(page, 12);
      expect(devicesStops).toBeGreaterThanOrEqual(3);

      await devices.enrolButton.focus();
      await page.keyboard.press('Enter');
      await expect(devices.enrolDialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(devices.enrolDialog).toHaveCount(0);
      await expect(devices.enrolButton).toBeFocused();

      await expectAccessible(page);
      await guards.assertClean();
      await guestGuards.assertClean();
    } finally {
      agents.stopAll();
    }
  });
});
