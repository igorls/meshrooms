import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { ComposerPage } from '../../pages/composer.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('M2 draft persistence across room switch @F5', () => {
  test('saves text and reply target synchronously and restores on room return', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const composer = new ComposerPage(page);
    const transcript = new TranscriptPage(page);

    await home.goto(coordinator.origin);
    const roomA = await home.createRoom('Ada', 'Draft Room A');
    await composer.sendMessage('Anchor message in A');
    const anchorRow = transcript.messageByText('Anchor message in A');
    await expect(anchorRow).toBeVisible({ timeout: 10_000 });

    await anchorRow.hover();
    await transcript.replyAction('Anchor message in A').click({ force: true });
    await composer.input().fill('Unfinished reply draft');
    await expect(composer.replyDraft()).toContainText('you');

    // Navigate immediately to /rooms and then into room B and back to room A
    await page.goto(`${coordinator.origin}/rooms`);
    const roomB = await home.createRoom('Ada', 'Draft Room B');
    await expect(composer.input()).toHaveValue('');

    await page.goto(`${coordinator.origin}/r/${roomA}`);
    await expect(composer.input()).toHaveValue('Unfinished reply draft', { timeout: 10_000 });
    await expect(composer.replyDraft()).toBeVisible();
    void roomB;

    await guards.assertClean();
  });
});
