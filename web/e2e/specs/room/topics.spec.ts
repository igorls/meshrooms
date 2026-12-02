import { expectAccessible } from '../../fixtures/a11y';
import { expect, test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

/**
 * Nested topics, from the room's side: a topic named in the rail is shown and tags what is sent; the composer's picker
 * finds or creates one; a tag on a message shows its topic, and the bar above the conversation leads back to the room.
 */
test.describe('Nested topics @topics @mobile', () => {
  test('a topic named in the rail tags what is sent, and the picker creates another', async ({ page, coordinator }, testInfo) => {
    const home = new RoomsHomePage(page);
    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Topics Room');
    const composer = new ComposerPage(page);
    const transcript = new TranscriptPage(page);
    const mobile = testInfo.project.name.includes('mobile');

    if (!mobile) {
      const tree = page.locator('mr-topic-tree');
      await tree.getByRole('button', { name: 'Add a topic' }).click();
      await tree.getByRole('textbox', { name: 'New topic' }).fill('Room UI / Work-first spec');
      await expect(tree.getByText('Becomes #room-ui › work-first-spec')).toBeVisible();
      await tree.getByRole('textbox', { name: 'New topic' }).press('Enter');
      await expect(tree.locator('.mr-topic-tree__item', { hasText: 'work-first-spec' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('mr-topic-bar')).toContainText('#room-ui›work-first-spec');
      await expect(composer.input()).toHaveAttribute('placeholder', /#room-ui › work-first-spec/);

      await composer.sendMessage('Stacks first, then topics.');
      // Showing the topic: the tag is left off its own messages; back to the whole room it is there.
      await page.locator('mr-topic-bar').getByRole('button', { name: 'Show all' }).click();
      await expect(page.locator('mr-topic-bar section')).toHaveCount(0);
      const row = transcript.messageByText('Stacks first, then topics.');
      await expect(row.locator('mr-topic-badge')).toContainText('room-ui›work-first-spec');
      await row.locator('mr-topic-badge button').click();
      await expect(page.locator('mr-topic-bar section')).toBeVisible();
      await page.locator('mr-topic-bar').getByRole('button', { name: 'Show all' }).click();
    }

    // The picker: create a topic by typing it, keyboard only.
    const picker = page.locator('[data-topic-picker]').first();
    await picker.click();
    const search = page.getByRole('combobox', { name: 'Find or create a topic' });
    await expect(search).toBeFocused();
    await search.fill('launch/press');
    await expect(page.getByRole('option', { name: /Create #launch › press/ })).toBeVisible();
    await search.press('Enter');
    await expect(picker).toBeFocused();
    await expect(picker).toContainText('launch › press');
    await composer.sendMessage('Press kit is in the shared folder.');
    if (!mobile) {
      await expect(page.locator('mr-topic-tree .mr-topic-tree__item', { hasText: 'press' })).toBeVisible();
    } else {
      await expect(page.locator('.mr-topic-bar__chip', { hasText: '#launch › press' })).toBeVisible();
    }

    await expectAccessible(page);
  });
});
