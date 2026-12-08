import { expect, test } from '../../fixtures/test';
import { expectAccessible } from '../../fixtures/a11y';
import { attachGuards } from '../../fixtures/guards';
import { BoardPage } from '../../pages/board.page';
import { ComposerPage } from '../../pages/composer.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ThisWorkPage } from '../../pages/this-work.page';
import { TranscriptPage } from '../../pages/transcript.page';

test.describe('Composer # task mentions & clickable task chips @F5 @mobile', () => {
  test('triggers # picker, inserts task:<shortId> on Enter, renders a clickable chip, and opens the task', async ({
    page,
    coordinator,
  }) => {
    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const board = new BoardPage(page);
    const composer = new ComposerPage(page);
    const transcript = new TranscriptPage(page);
    const work = new ThisWorkPage(page);

    await home.goto(coordinator.origin);
    await home.createRoom('Ada', 'Task Mentions Room');

    // Add a task to the room board, then close the panel so clicking the chip must reopen it.
    await room.openTasks();
    await expect(board.root()).toBeVisible({ timeout: 10_000 });
    await board.newTaskInput().fill('Ship task chips');
    await board.addTaskButton().click();
    await expect(board.taskCard('Ship task chips')).toBeVisible({ timeout: 10_000 });
    await room.closePanel();
    await expect(board.root()).toBeHidden();

    // Type # to trigger autocomplete, pick with Enter, and send the message.
    const input = composer.input();
    await input.click();
    await input.pressSequentially('Check #ship', { delay: 15 });

    const option = composer.taskMentionOptions().filter({ hasText: 'Ship task chips' }).first();
    await expect(option).toBeVisible({ timeout: 10_000 });
    await input.press('Enter');

    await expect(input).toHaveValue(/^Check task:[0-9a-f]{8} $/);
    await expect(composer.taskMentionOptions()).toHaveCount(0);

    await input.pressSequentially('please', { delay: 15 });
    await composer.sendButton().click();

    // Sent message renders a clickable chip instead of raw task:<id> text.
    const row = transcript.messageByText('please').first();
    await expect(row).toBeVisible({ timeout: 10_000 });
    const chip = row.locator('button.md-task-ref').first();
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await expect(chip).toContainText('Ship task chips');
    await expect(chip).not.toHaveAttribute('title');
    await expect
      .poll(() =>
        chip.evaluate(el => {
          const id = el.getAttribute('aria-describedby')?.split(/\s+/)[0];
          return (id && el.ownerDocument.getElementById(id)?.textContent) ?? null;
        }),
      )
      .toBe('Ship task chips');

    // Clicking the chip opens the side panel focused on that task.
    await chip.click();
    await expect(work.taskDetail()).toBeVisible({ timeout: 10_000 });
    await expect(work.detailTitle()).toHaveText('Ship task chips');

    await expectAccessible(page);
    await guards.assertClean();
  });
});
