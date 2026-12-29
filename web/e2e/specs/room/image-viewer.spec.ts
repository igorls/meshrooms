import type { Page } from '@playwright/test';
import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { png } from '../../fixtures/png';
import { ComposerPage } from '../../pages/composer.page';
import { FilesPage } from '../../pages/files.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { TranscriptPage } from '../../pages/transcript.page';

const image = (name: string, rgb: [number, number, number]) => ({ name, mimeType: 'image/png', buffer: png(rgb, 160, 100) });

/** A room with two messages of images: the login page, then the checkout page before and after. */
async function roomWithImages(page: Page, origin: string) {
  const composer = new ComposerPage(page);
  const transcript = new TranscriptPage(page);
  const home = new RoomsHomePage(page);
  await home.goto(origin);
  await home.createRoom('Ada', 'Checkout redesign');
  await composer.fileInput().setInputFiles(image('login.png', [40, 93, 229]));
  await composer.sendMessage('The login page');
  await expect(transcript.imageThumbButton('The login page')).toBeVisible({ timeout: 15_000 });
  await composer.fileInput().setInputFiles([image('before.png', [63, 143, 111]), image('after.png', [229, 120, 40])]);
  await composer.sendMessage('Checkout, before and after');
  await expect(transcript.imageThumbButton('Checkout, before and after')).toHaveCount(2, { timeout: 15_000 });
  const viewer = page.locator('mr-image-viewer');
  return { transcript, viewer, title: viewer.locator('#mr-image-viewer-title') };
}

test.describe('Image viewer @F6 @mobile', () => {
  test("steps through a message's images sideways and through the messages up and down, then answers one", async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const { transcript, viewer, title } = await roomWithImages(page, coordinator.origin);

    await transcript.imageThumbButton('Checkout, before and after').first().click();
    await expect(title).toHaveText('before.png');
    await expect(viewer.locator('.mr-image-viewer__count')).toHaveText('1 of 2');
    const window = page.viewportSize()!;
    await expect.poll(async () => await viewer.boundingBox()).toMatchObject({ x: 0, y: 0, ...window });
    await expectAccessible(page);

    await page.keyboard.press('ArrowRight');
    await expect(title).toHaveText('after.png');
    await page.keyboard.press('ArrowRight');
    await expect(title).toHaveText('after.png');

    await viewer.getByRole('button', { name: 'Previous message with images' }).click();
    await expect(title).toHaveText('login.png');
    await expect(viewer.locator('.mr-image-viewer__count')).toHaveCount(0);

    await viewer.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(viewer).toHaveCount(0);
    await expect(page.locator('mr-composer mr-reply-draft')).toBeVisible();
    await new ComposerPage(page).sendMessage('This one is approved');
    await expect(transcript.messageByText('This one is approved')).toContainText('The login page');
    await guards.assertClean();
  });
});

test.describe('Image viewer over a narrow window @F6 @F27', () => {
  test.use({ viewport: { width: 900, height: 700 } });

  test('goes to the message from Files, out from behind the panel', async ({ page, coordinator }) => {
    const { transcript, viewer, title } = await roomWithImages(page, coordinator.origin);
    const files = new FilesPage(page);
    await new RoomPageObject(page).openFiles();
    await files.root().getByRole('button', { name: 'Open login.png, shared by Ada' }).click();
    await expect(title).toHaveText('login.png');
    await expect(viewer.locator('.mr-image-viewer__count')).toHaveText('3 of 3');
    await viewer.getByRole('button', { name: 'Show in chat' }).click();
    await expect(viewer).toHaveCount(0);
    await expect(files.root()).toBeHidden();
    await expect(transcript.messageByText('The login page')).toHaveClass(/mr-message--highlighted/);
    await expect(transcript.messageByText('The login page')).toBeInViewport();
  });
});
