import { expect, test } from '../../fixtures/test';
import { attachGuards } from '../../fixtures/guards';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { RoomPageObject } from '../../pages/room.page';
import { ShellPage } from '../../pages/shell.page';

test.describe('M1 i18n locale switching @i18n-only @F1', () => {
  test('renders home, room header, and preferences in pt-BR and switches between pt-BR and EN cleanly', async ({ page, coordinator }) => {
    const warnings: string[] = [];
    page.on('console', msg => {
      if (msg.text().includes('[i18n] missing')) warnings.push(msg.text());
    });

    const guards = await attachGuards(page, coordinator.origin);
    const home = new RoomsHomePage(page);
    const room = new RoomPageObject(page);
    const shell = new ShellPage(page);

    await home.goto(coordinator.origin);
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    await expect(home.heading()).toHaveText('Criar uma sala');

    await home.nameInput().fill('Maria');
    await home.titleInput().fill('Projeto Alfa');
    await home.createButton().click();
    await page.waitForURL(/\/r\/[a-f0-9-]{36}$/);

    await expect(room.title()).toHaveText('Projeto Alfa');
    await expect(shell.selfCard()).toContainText('Anfitrião da sala');
    await expect(room.decisionsToggle()).toContainText('Decisões');
    await expect(room.tasksToggle()).toContainText('Tarefas');
    await expect(room.detailsToggle()).toContainText('Detalhes da sala');

    // Open SelfCard preferences popover in pt-BR and switch to English
    await shell.preferencesButton().click();
    await page.getByRole('combobox', { name: 'Idioma' }).click();
    await page.getByRole('option', { name: 'English' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(room.decisionsToggle()).toContainText('Decisions');
    await expect(room.tasksToggle()).toContainText('Tasks');
    await expect(room.detailsToggle()).toContainText('Room details');
    await expect(shell.selfCard()).toContainText('Room host');

    // Switch back to Browser default (pt-BR)
    await page.getByRole('combobox', { name: 'Language' }).click();
    await page.getByRole('option', { name: 'Browser default' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    await expect(room.decisionsToggle()).toContainText('Decisões');

    expect(warnings).toEqual([]);
    await guards.assertClean();
  });
});
