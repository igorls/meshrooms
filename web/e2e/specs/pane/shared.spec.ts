import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomDetailsPage } from '../../pages/room-details.page';
import { ComposerPage } from '../../pages/composer.page';
import { TranscriptPage } from '../../pages/transcript.page';

/** A small PNG of one colour, so each picture is its own file. */
function png(rgb: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const size = 8;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlibStore(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Deflate's stored (uncompressed) form: enough for a few bytes of picture. */
function zlibStore(data: Buffer): Buffer {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const len = Buffer.alloc(4);
  len.writeUInt16LE(data.length, 0);
  len.writeUInt16LE(~data.length & 0xffff, 2);
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(((b << 16) | a) >>> 0);
  return Buffer.concat([Buffer.from([0x78, 0x01, 0x01]), len, data, adler]);
}

test.describe('M3 Shared tab (files & pinned repositories) @F27 @mobile @cross', () => {
  test('pins and unpins repositories and shows shared files section', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const details = new RoomDetailsPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Shared Suite');
    await room.openDetails();
    await details.tab('Shared').click();

    await expect(details.repoInput()).toBeVisible();
    await details.repoInput().fill('wormdb/meshrooms');
    await details.pinRepoButton().click();
    await expect(details.root()).toContainText('wormdb/meshrooms');

    await details.root().getByRole('button', { name: /^(?:Unpin wormdb\/meshrooms|Desafixar wormdb\/meshrooms)$/i }).click();
    await expect(details.root().locator('.mr-shared-tab__repo-list')).toHaveCount(0);

    await expectAccessible(page);
    await guards.assertClean();
  });
});

test.describe('Shared tab images @F27', () => {
  test('lists the room’s images newest first, steps through them in the viewer and goes to a message', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const composer = new ComposerPage(page);
    const transcript = new TranscriptPage(page);
    const details = new RoomDetailsPage(page);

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

    await room.openDetails();
    await details.tab('Shared').click();
    const grid = details.root().locator('.mr-shared-images__grid');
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
    await viewer.getByRole('button', { name: 'Show message' }).click();
    await expect(viewer).toHaveCount(0);
    await expect(transcript.messageByText('Two more pictures')).toHaveClass(/mr-message--highlighted/);

    await guards.assertClean();
  });
});
