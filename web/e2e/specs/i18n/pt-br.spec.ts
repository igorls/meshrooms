import { expect, type Page } from '@playwright/test';
import { expectAccessible } from '../../fixtures/a11y';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { collectPtBrLeaks } from '../../fixtures/i18n-audit';
import { startStaticCspServer } from '../../fixtures/static-csp';
import { test } from '../../fixtures/test';
import { ComposerPage } from '../../pages/composer.page';
import { DecisionsPage } from '../../pages/decisions.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { LobbyPage } from '../../pages/lobby.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { FilesPage } from '../../pages/files.page';
import { RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ShellPage } from '../../pages/shell.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { BoardPage } from '../../pages/board.page';
import { TranscriptPage } from '../../pages/transcript.page';

// User-provided fixture text that may stay as typed.
const HOST = 'Ada';
const GUEST = 'Grace';
const ROOM = 'Sala Auditoria';
const MESSAGE = 'Mensagem de teste numero um';
const AGENT = 'Robo';
const TASK = 'Revisar o contrato';
const ALLOW = [HOST, GUEST, ROOM, MESSAGE, AGENT, TASK];

async function audit(page: Page, surface: string, leaks: string[]) {
  leaks.push(...(await collectPtBrLeaks(page, surface, ALLOW)));
}

test.describe('M7 pt-BR end to end (the browser asks for pt-BR; nothing stored) @i18n @i18n-only', () => {
  test('every M7 surface renders in Portuguese with pt-BR formats, no raw keys, no English, and axe clean', async ({
    page,
    people,
    relayCoordinator,
  }) => {
    test.setTimeout(240_000);
    const origin = relayCoordinator.origin;
    const guards = await attachGuards(page, origin);
    const leaks: string[] = [];
    const agents = new AgentFactory();

    const home = new RoomsHomePage(page);
    const shell = new ShellPage(page);
    const room = new RoomPageObject(page);
    const transcript = new TranscriptPage(page);
    const composer = new ComposerPage(page);
    const pane = new SidePanePage(page);
    const settings = new RoomSettingsPageObject(page);
    const files = new FilesPage(page);
    const decisions = new DecisionsPage(page);
    const board = new BoardPage(page);
    const invite = new InviteDialogPageObject(page);
    const mesh = new MeshDialogPageObject(page);
    const devices = new DevicesPageObject(page);

    try {
      // Home: <html lang>, headings, labels, and localized validation messages.
      await home.goto(origin);
      await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
      await expect(home.heading()).toHaveText('Criar uma sala');
      expect(await page.evaluate(() => localStorage.getItem('meshrooms:locale'))).toBeNull();
      await expect(page.getByLabel('Qual é o seu nome?', { exact: true })).toBeVisible();
      await expect(home.createButton()).toHaveText('Continuar');
      await home.createButton().click();
      await expect(page.getByText('Digite seu nome', { exact: true })).toBeVisible();
      await audit(page, 'Home (name)', leaks);
      await home.nameInput().fill(HOST);
      await home.nameInput().press('Enter');
      await expect(page.getByLabel('Dê um nome à sala', { exact: true })).toBeVisible();
      await expect(home.createButton()).toHaveText('Criar sala');
      await home.createButton().click();
      await expect(page.getByText('Digite o nome da sala', { exact: true })).toBeVisible();
      await audit(page, 'Home (validation)', leaks);
      await expectAccessible(page);

      // Room header and composer.
      const roomId = await home.createRoom(HOST, ROOM);
      await expect(room.title()).toHaveText(ROOM);
      await expect(room.subtitle()).toContainText(/1 pessoa/);
      await expect(room.inviteButton()).toContainText('Convidar');
      await expect(composer.input()).toHaveAttribute('placeholder', /Mensagem para/);
      await audit(page, 'Room (empty)', leaks);

      // Lobby (guest) and admission (host).
      const guest = await people.create(GUEST);
      const guestGuards = await attachGuards(guest.page, origin);
      const lobby = new LobbyPage(guest.page);
      await guest.page.goto(`${origin}/r/${roomId}`);
      await expect(guest.page.locator('html')).toHaveAttribute('lang', 'pt-BR');
      await expect(lobby.askToJoinButton()).toHaveText('Pedir para entrar', { timeout: 15_000 });
      await audit(guest.page, 'Lobby', leaks);
      await lobby.requestJoin(GUEST);
      await expect(lobby.subheading()).toHaveText('Aguardando aprovação', { timeout: 15_000 });
      await audit(guest.page, 'Lobby (waiting)', leaks);
      await expect(room.admitButton(GUEST)).toHaveText('Admitir', { timeout: 15_000 });
      await audit(page, 'Room (request)', leaks);
      await room.admitButton(GUEST).click();
      await expect(new RoomPageObject(guest.page).title()).toHaveText(ROOM, { timeout: 20_000 });

      // Messages and pt-BR time formats (24-hour clock).
      await composer.sendMessage(MESSAGE);
      await expect(new TranscriptPage(guest.page).messageByText(MESSAGE)).toBeVisible({ timeout: 20_000 });
      await expect(room.subtitle()).toContainText(/2 pessoas/);
      const times = await transcript.messageByText(MESSAGE).first().locator('time').allTextContents();
      for (const t of times) expect(t).not.toMatch(/AM|PM/);
      await audit(page, 'Room (messages)', leaks);
      await expectAccessible(page);

      // Find in room.
      await expect(transcript.findButton()).toBeVisible();
      await transcript.findButton().click();
      await expect(transcript.findInput()).toHaveAttribute('placeholder', 'Buscar na sala…');
      await transcript.findInput().fill('teste numero');
      await expect(transcript.findStatus()).toHaveText('1 de 1');
      await audit(page, 'Find (match)', leaks);
      await transcript.findInput().fill('zzzz-sem-resultado');
      await expect(transcript.findStatus()).toHaveText('Sem resultados');
      await audit(page, 'Find (no match)', leaks);
      await transcript.findCloseButton().click();

      // Invite dialog: two tabs, then an agent joins so the Mesh dialog has someone to show.
      await room.inviteButton().click();
      await expect(invite.dialog()).toBeVisible();
      for (const tab of [/pessoa/i, /agente/i]) {
        await invite.selectTab(tab);
        await audit(page, `Invite ${tab.source}`, leaks);
      }
      await invite.selectTab(/agente/i);
      const link = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(await invite.createAgentInvite(AGENT));
      expect(link).toBeTruthy();
      await expectAccessible(page, { include: ['dialog[mrDialog]'] });
      await invite.close();
      agents.create().connect(link![0]);
      const admitAgent = room.admitButton(AGENT).first();
      if (await admitAgent.isVisible({ timeout: 3_000 }).catch(() => false)) await admitAgent.click();
      await expect(page.locator('mr-agent-strip')).toBeVisible({ timeout: 20_000 });

      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      await audit(page, 'Mesh (agents)', leaks);
      await mesh.viewSwitch().getByRole('button').nth(1).click();
      await audit(page, 'Mesh (connections)', leaks);
      await mesh.close();

      // The Work panel: Tasks, its first page, Files and Decisions; and the pages of Room settings.
      await room.openTasks();
      await expect(board.root()).toBeVisible();
      await board.newTaskInput().fill(TASK);
      await board.addTaskButton().click();
      await expect(board.taskCard(TASK)).toBeVisible();
      await audit(page, 'Tasks', leaks);
      await board.advanceButton(TASK).click();
      await room.openWork();
      await expect(pane.workingRow(TASK)).toBeVisible();
      await expect(pane.sectionRows()).toHaveText([/^Decisões/, /^Tarefas/, /^Arquivos/, /^Canvas/]);
      await audit(page, 'Activity', leaks);
      await room.openFiles();
      await expect(files.shared()).toBeVisible();
      await audit(page, 'Files', leaks);
      await expectAccessible(page, { include: ['#browser-documents'] });
      await room.openSettings();
      for (const [tab, label] of [
        ['general', 'Geral'],
        ['members', 'Membros'],
        ['notifications', 'Notificações'],
        ['rules', 'Regras'],
        ['you', 'Você nesta sala'],
      ] as const) {
        await settings.show(tab);
        await expect(settings.tab(tab)).toContainText(label);
        await audit(page, `Room settings ${tab}`, leaks);
      }
      await expectAccessible(page, { include: ['mr-room-settings-dialog'] });
      await settings.close();
      await room.openDecisions();
      await expect(decisions.panel()).toBeVisible();
      await audit(page, 'Decisions', leaks);
      await decisions.closeButton().click();

      // Locale and theme pickers (mr-select) in the self card.
      await shell.preferencesButton().click();
      await expect(page.locator('mr-settings-dialog')).toBeVisible();
      await audit(page, 'Preferences', leaks);
      await shell.themeCombobox().click();
      await expect(page.getByRole('option', { name: 'Sistema', exact: true })).toBeVisible();
      await expect(page.getByRole('option', { name: 'Claro', exact: true })).toBeVisible();
      await expect(page.getByRole('option', { name: 'Escuro', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await shell.localeCombobox().click();
      await expect(page.getByRole('option', { name: 'Padrão do navegador', exact: true })).toBeVisible();
      await expect(page.getByRole('option', { name: 'Português (Brasil)', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await page.locator('mr-settings-dialog').getByRole('button', { name: 'Fechar' }).click();
      await expect(page.locator('mr-settings-dialog')).toBeHidden();
      // Looking is not choosing: nothing was written.
      expect(await page.evaluate(() => [localStorage.getItem('meshrooms:locale'), localStorage.getItem('meshrooms:theme')])).toEqual([null, null]);

      // The same room in a second tab of this browser: both tabs hold it.
      const second = await page.context().newPage();
      const secondGuards = await attachGuards(second, origin);
      await second.goto(`${origin}/r/${roomId}`);
      await expect(second.locator('mr-room-header')).toContainText('Membros', { timeout: 20_000 });
      await expect(second.locator('mr-composer')).toBeVisible();
      await audit(second, 'Room (second tab)', leaks);
      await expectAccessible(second);
      await second.close();

      // /devices.
      await devices.goto(origin);
      await expect(devices.heading).toHaveText('Dispositivos');
      await audit(page, '/devices', leaks);
      await devices.openEnrolDialog();
      await audit(page, 'Enrol dialog', leaks);
      await devices.enrolDialog.locator('button.mr-btn--close').click();
      await expectAccessible(page);

      // Not found (the SPA's own route).
      const staticSrv = await startStaticCspServer();
      try {
        const visitor = await people.create('Visitante');
        const visitorGuards = await attachGuards(visitor.page, staticSrv.origin);
        await visitor.page.goto(`${staticSrv.origin}/r/not-a-uuid`);
        await expect(visitor.page.getByRole('heading', { name: 'Página não encontrada' })).toBeVisible();
        await audit(visitor.page, 'Not found', leaks);
        await visitorGuards.assertClean();
      } finally {
        await staticSrv.close();
      }

      expect(leaks, 'pt-BR leaks (English phrases, raw keys, 12-hour times)').toEqual([]);
      await guards.assertClean();
      await guestGuards.assertClean();
      await secondGuards.assertClean();
    } finally {
      agents.stopAll();
    }
  });
});
