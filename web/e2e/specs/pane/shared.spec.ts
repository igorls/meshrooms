import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { png } from '../../fixtures/png';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { FilesPage } from '../../pages/files.page';
import { ComposerPage } from '../../pages/composer.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('Files: shared files & pinned repositories @F27 @mobile @cross', () => {
  test('pins and unpins repositories and shows shared files section', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const files = new FilesPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Shared Suite');
    await room.openFiles();

    await expect(files.repoInput()).toBeVisible();
    await files.repoInput().fill('wormdb/meshrooms');
    await files.pinRepoButton().click();
    await expect(files.root()).toContainText('wormdb/meshrooms');

    await files.root().getByRole('button', { name: /^(?:Unpin wormdb\/meshrooms|Desafixar wormdb\/meshrooms)$/i }).click();
    await expect(files.repoList()).toHaveCount(0);

    await expectAccessible(page);
    await guards.assertClean();
  });
});

test.describe('Files: images @F27', () => {
  test('lists the room’s images newest first, steps through them in the viewer and goes to a message', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const composer = new ComposerPage(page);
    const transcript = new TranscriptPage(page);
    const files = new FilesPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Images Suite');

    await composer.fileInput().setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: png([40, 93, 229]) });
    await composer.sendMessage('The first picture');
    await expect(transcript.imageThumbButton('The first picture')).toBeVisible({ timeout: 15_000 });
    await composer.fileInput().setInputFiles([
      { name: 'second.png', mimeType: 'image/png', buffer: png([63, 143, 111]) },
      { name: 'third.png', mimeType: 'image/png', buffer: png([229, 120, 40]) },
    ]);
    await composer.sendMessage('Two more pictures');
    await expect(transcript.imageThumbButton('Two more pictures')).toHaveCount(2, { timeout: 15_000 });

    await room.openFiles();
    const grid = files.imagesGrid();
    await expect(grid.locator('img')).toHaveCount(3, { timeout: 15_000 });
    expect(await grid.locator('img').evaluateAll(imgs => imgs.map(img => img.getAttribute('alt')))).toEqual([
      'second.png',
      'third.png',
      'first.png',
    ]);
    await expectAccessible(page);

    const third = grid.getByRole('button', { name: /^Open third\.png, shared by Ada$/ });
    await third.click();
    const viewer = page.locator('mr-image-viewer');
    await expect(viewer.locator('#mr-image-viewer-title')).toHaveText('third.png');
    await expect(viewer.locator('.mr-image-viewer__count')).toHaveText('2 of 3');
    await page.keyboard.press('ArrowRight');
    await expect(viewer.locator('#mr-image-viewer-title')).toHaveText('first.png');
    await expect(viewer.locator('.mr-image-viewer__download')).toHaveAttribute('download', 'first.png');
    await expectAccessible(page);

    // Escape closes and gives focus back to the tile.
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(third).toBeFocused();

    await third.click();
    await viewer.getByRole('button', { name: 'Show in chat' }).click();
    await expect(viewer).toHaveCount(0);
    await expect(transcript.messageByText('Two more pictures')).toHaveClass(/mr-message--highlighted/);

    await guards.assertClean();
  });
});
