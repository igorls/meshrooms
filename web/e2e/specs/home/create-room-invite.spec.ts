import { expect, test } from '@playwright/test';
import { expectAccessible } from '../../fixtures/a11y';
import { startCoordinator } from '../../fixtures/coordinator';
import { freePort } from '../../fixtures/test';
import { RoomsHomePage } from '../../pages/rooms-home.page';

const SHOTS = process.env['SHOTS_OUT'];

test.describe('First-run flow where the room service asks for a beta invite @F1 @mobile', () => {
  test('asks for the invite last, offers the BentoKit sign-in there, and keeps a refused code on its step', async ({ page }, testInfo) => {
    const coordinator = await startCoordinator({
      port: await freePort(),
      invites: true,
      accountIssuer: 'http://127.0.0.1:9',
    });
    try {
      const home = new RoomsHomePage(page);
      const flow = page.locator('mr-create-room');
      const steps = page.locator('.mr-home__steps');
      const shot = async (name: string): Promise<void> => {
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/invite-${testInfo.project.name}-${name}.png` });
      };

      await home.goto(coordinator.origin);
      // The invite is in the row of steps from the first question on.
      await expect(steps.getByRole('listitem')).toHaveText([/You/, /Room/, /Beta invite/]);
      await expect(flow.locator('[data-create-sign-in]')).toHaveCount(0);

      await home.nameInput().fill('Ada');
      await home.nameInput().press('Enter');
      await expect(home.createButton()).toHaveText('Continue');
      await home.titleInput().fill('Analytical Engine');
      await home.titleInput().press('Enter');

      await expect(page.getByLabel('Enter your beta invite')).toBeVisible();
      await expect(home.createButton()).toHaveText('Create room');
      await expect(flow.getByRole('button', { name: 'Sign in with BentoKit' })).toBeVisible();
      // The invite stands as a gate on the map's link to the room.
      const gate = page.locator('.mr-home-mesh__gate');
      await expect(gate).toBeVisible();
      await expect(gate).not.toHaveClass(/is-refused/);
      await shot('step');
      await expectAccessible(page);

      // No code: refused at the field.
      await home.createButton().click();
      await expect(home.inviteInput()).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByText('Enter your invite code', { exact: true })).toBeVisible();

      // A code the service doesn't know: the question stays, with what the service said.
      await home.inviteInput().fill('AAAA-BBBB-CCCC-DDDD');
      await home.createButton().click();
      await expect(flow.locator('.mr-flow__error')).toBeVisible();
      await expect(home.inviteInput()).toBeVisible();
      await expect(gate).toHaveClass(/is-refused/);
      await expect(page).toHaveURL(/\/rooms$/);
      await shot('refused');
      await expectAccessible(page);

      // Earlier answers are a press away, and kept.
      await steps.getByRole('button', { name: 'You' }).click();
      await expect(home.nameInput()).toHaveValue('Ada');
    } finally {
      await coordinator.stop();
    }
  });
});
