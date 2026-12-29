import { expect, type Page } from '@playwright/test';
import { AgentFactory } from '../../fixtures/agent';
import { attachGuards } from '../../fixtures/guards';
import { startStaticCspServer } from '../../fixtures/static-csp';
import { test } from '../../fixtures/test';
import { BoardPage } from '../../pages/board.page';
import { ComposerPage } from '../../pages/composer.page';
import { DecisionsPage } from '../../pages/decisions.page';
import { DevicesPageObject } from '../../pages/devices.page';
import { InviteDialogPageObject } from '../../pages/invite.page';
import { LobbyPage } from '../../pages/lobby.page';
import { MeshDialogPageObject } from '../../pages/mesh.page';
import { FilesPage } from '../../pages/files.page';
import { ROOM_SETTINGS_TABS, RoomSettingsPageObject } from '../../pages/room-settings.page';
import { RoomPageObject } from '../../pages/room.page';
import { RoomsHomePage } from '../../pages/rooms-home.page';
import { ShellPage } from '../../pages/shell.page';
import { SidePanePage } from '../../pages/side-pane.page';
import { ThisWorkPage } from '../../pages/this-work.page';

const FIXTURE_HOST = 'AdaFixture';
const FIXTURE_GUEST = 'GraceFixture';
const FIXTURE_ROOM = 'AuditFixtureRoom';
const FIXTURE_MSG = 'AuditFixtureMessageToken';
const FIXTURE_TASK = 'AuditFixtureTaskToken';
const FIXTURE_AGENT = 'AuditFixtureAgentToken';
const FIXTURE_REPO = 'fixture-org/fixture-repo';

// Only proper brand names, technical codes/identifiers, and language endonyms that intentionally stay untranslated.
const ALLOWLIST_EXACT = [
  'Português (Brasil)',
  'DeepSeek Harness',
  'XXXX-XXXX-XXXX-XXXX',
  'Hermes Agent',
  'Claude Code',
  'XXXX-XXXX-XXXX-XXXX',
  'Antigravity',
  'Ctrl/Cmd+F',
  'Codex CLI',
  'Codex app',
  'Meshrooms',
  'BentoKit',
  'Grok Bot',
  'English',
  'WormDB',
  'Claude',
  'GitHub',
  'Hermes',
  'Codex',
  'Muse',
  'en-XA',
  'pt-BR',
  'Relay',
  'TURN',
  'Bun',
  'P2P',
  'QR',
  FIXTURE_HOST,
  FIXTURE_GUEST,
  FIXTURE_ROOM,
  FIXTURE_MSG,
  FIXTURE_TASK,
  FIXTURE_AGENT,
  FIXTURE_REPO,
].sort((a, b) => b.length - a.length);

async function collectPseudoLeaks(page: Page, surface: string): Promise<string[]> {
  const raw = await page.evaluate(() => {
    const out: Array<{ source: string; text: string }> = [];
    const stripPseudo = (value: string): string => {
      let depth = 0;
      let rest = '';
      for (const ch of value) {
        if (ch === '\u27e6') {
          depth++;
        } else if (ch === '\u27e7') {
          if (depth > 0) depth--;
        } else if (depth === 0) {
          rest += ch;
        }
      }
      return rest.trim();
    };

    const isVisible = (el: Element): boolean => {
      if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
      const closedDetails = el.closest('details:not([open])');
      if (closedDetails && !el.closest('summary')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const titleLeft = stripPseudo(document.title);
    if (titleLeft) out.push({ source: 'document.title', text: titleLeft });

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node.textContent ?? '').trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el || !isVisible(el)) continue;
      if (el.closest('code, pre, [mrCode], .mr-word-grid__word, .mr-room-requests__detail')) continue;
      const leftover = stripPseudo(text);
      if (leftover) {
        out.push({ source: `${el.tagName.toLowerCase()}.${el.className}`, text: leftover });
      }
    }

    for (const el of Array.from(document.querySelectorAll('*'))) {
      if (!isVisible(el)) continue;
      for (const attr of ['aria-label', 'placeholder', 'title'] as const) {
        const val = el.getAttribute(attr);
        if (!val) continue;
        const leftover = stripPseudo(val);
        if (leftover) {
          out.push({ source: `${el.tagName.toLowerCase()}[${attr}]`, text: leftover });
        }
      }
    }
    return out;
  });

  const leaks: string[] = [];
  const fixtureTerms = [FIXTURE_HOST, FIXTURE_GUEST, FIXTURE_ROOM, FIXTURE_MSG, FIXTURE_TASK, FIXTURE_AGENT, FIXTURE_REPO];
  for (const item of raw) {
    let cleaned = item.text;
    for (const f of fixtureTerms) cleaned = cleaned.split(f).join(' ');
    for (const allow of ALLOWLIST_EXACT) cleaned = cleaned.split(allow).join(' ');
    // Remove URLs, meshrooms:// links, hex fingerprints, time/date digits, punctuation, emoji
    cleaned = cleaned
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/meshrooms:\/\/\S+/g, ' ')
      .replace(/\b[0-9a-f]{4,}\b/gi, ' ')
      .replace(/\d+(?::\d+)?\s*(?:AM|PM|KB|MB|KiB|MiB|ms|s|m|h|d)?/g, ' ')
      .replace(/[\p{P}\p{S}\p{Z}\s]+/gu, ' ')
      .trim();

    if (/[A-Za-z]{2,}/.test(cleaned)) {
      leaks.push(`[${surface}] ${item.source}: "${item.text}" (remaining: "${cleaned}")`);
    }
  }
  return leaks;
}

const ENGLISH_ONLY_LEAK_PHRASES = [
  'Create a room',
  'Your rooms',
  'Room settings',
  'Needs you',
  'Decisions',
  'Tasks',
  'Waiting for approval',
  'Ask to join',
  'Invite a person',
  'An AI agent',
  'My phone',
  'Who runs what',
  'Connections',
  'Only people',
  'People and agents',
  'Every message',
  'Control a machine',
  'Linked machines',
  'Send prompt',
  'No machines enrolled yet',
  'Page not found',
  'Language',
  'Appearance',
];

async function collectPtBrEnglishLeaks(page: Page, surface: string): Promise<string[]> {
  const bodyText = await page.evaluate(() => document.body.innerText);
  const found: string[] = [];
  for (const phrase of ENGLISH_ONLY_LEAK_PHRASES) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'm').test(bodyText)) {
      found.push(`[${surface}] leaked English "${phrase}"`);
    }
  }
  return found;
}

test.describe('M6 i18n hardcoded-string audit across en-XA and pt-BR @F1 @F2 @F6 @F7 @F10 @F14 @F18 @F22 @F24 @F25 @F29 @F31 @i18n', () => {
  test('renders zero unlocalized text outside ⟦⟧ in en-XA across every route and dialog', async ({
    page,
    people,
    relayCoordinator,
  }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => {
      localStorage.setItem('meshrooms:locale', 'en-XA');
    });
    const guards = await attachGuards(page, relayCoordinator.origin);
    const guest = await people.create('Guest');
    await guest.page.addInitScript(() => {
      localStorage.setItem('meshrooms:locale', 'en-XA');
    });
    const guestGuards = await attachGuards(guest.page, relayCoordinator.origin);
    const agents = new AgentFactory();

    const allLeaks: string[] = [];
    try {
      const home = new RoomsHomePage(page);
      const lobby = new LobbyPage(guest.page);
      const room = new RoomPageObject(page);
      const shell = new ShellPage(page);
      const composer = new ComposerPage(page);
      const pane = new SidePanePage(page);
      const work = new ThisWorkPage(page);
      const settings = new RoomSettingsPageObject(page);
      const files = new FilesPage(page);
      const decisions = new DecisionsPage(page);
      const board = new BoardPage(page);
      const invite = new InviteDialogPageObject(page);
      const mesh = new MeshDialogPageObject(page);
      const devices = new DevicesPageObject(page);

      await home.goto(relayCoordinator.origin);
      await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA');
      await expect(home.nameInput()).toBeVisible({ timeout: 15_000 });
      allLeaks.push(...(await collectPseudoLeaks(page, 'Home')));

      const roomId = await home.createRoom(FIXTURE_HOST, FIXTURE_ROOM);
      await expect(room.title()).toHaveText(FIXTURE_ROOM);
      allLeaks.push(...(await collectPseudoLeaks(page, 'Room empty')));

      await guest.page.goto(`${relayCoordinator.origin}/r/${roomId}`);
      await expect(lobby.nameInput()).toBeVisible({ timeout: 15_000 });
      allLeaks.push(...(await collectPseudoLeaks(guest.page, 'Lobby')));
      await lobby.requestJoin(FIXTURE_GUEST);
      await expect(lobby.subheading()).toBeVisible({ timeout: 15_000 });
      allLeaks.push(...(await collectPseudoLeaks(guest.page, 'Lobby waiting')));

      await composer.sendMessage(FIXTURE_MSG);

      // InviteDialog tabs + connect agent
      await room.inviteButton().click();
      await expect(invite.dialog()).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Invite Person')));
      const inviteTabs = invite.tabs().getByRole('tab');
      await inviteTabs.nth(1).click();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Invite Agent')));
      const link = await invite.createAgentInvite(FIXTURE_AGENT);
      const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(link);
      expect(match).toBeTruthy();
      await invite.close();

      await page.locator('[data-connect-phone]:visible').first().click();
      await expect(page.locator('mr-phone-dialog')).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Connect Phone')));
      await page.locator('mr-phone-dialog button.mr-btn--close').click();

      const scripted = agents.create();
      await scripted.connect(match![0]);
      const meshReady = room.agentHere();
      await expect
        .poll(
          async () => {
            const admit = room.requestRow(FIXTURE_AGENT).locator('button.mr-room-requests__admit').first();
            if (await admit.isVisible().catch(() => false)) {
              await admit.click().catch(() => undefined);
            }
            return meshReady.isVisible();
          },
          { timeout: 15_000 },
        )
        .toBe(true);

      // MeshDialog
      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Mesh Agents')));
      await mesh.viewSwitch().getByRole('button').nth(1).click();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Mesh Connections')));
      await mesh.close();

      // The Work panel's pages, one task, and Room settings
      await room.openTasks();
      await expect(board.root()).toBeVisible();
      await board.newTaskInput().fill(FIXTURE_TASK);
      await board.addTaskButton().click();
      await expect(board.taskCard(FIXTURE_TASK)).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'TaskBoard')));

      await board.advanceButton(FIXTURE_TASK).click();
      await room.openWork();
      await expect(pane.workingRow(FIXTURE_TASK)).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'WorkHome')));
      await pane.workingRow(FIXTURE_TASK).click();
      await expect(work.taskDetail()).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'TaskDetail')));

      await room.openFiles();
      await expect(files.shared()).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Files')));

      await room.openSettings();
      for (const tab of ROOM_SETTINGS_TABS) {
        await settings.show(tab);
        allLeaks.push(...(await collectPseudoLeaks(page, `RoomSettings-${tab}`)));
      }
      await settings.close();

      await room.openDecisions();
      await expect(decisions.panel()).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'Decisions')));
      await decisions.panel().locator('button.mr-btn--close').click();

      // SelfCard preferences
      await shell.preferencesButton().click();
      await expect(page.locator('mr-settings-dialog')).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'SelfCard')));
      await page.keyboard.press('Escape');

      // /devices + EnrolDialog
      await devices.goto(relayCoordinator.origin);
      allLeaks.push(...(await collectPseudoLeaks(page, '/devices')));
      await devices.main.locator('header button.mr-btn--primary').click();
      await expect(devices.enrolDialog).toBeVisible();
      allLeaks.push(...(await collectPseudoLeaks(page, 'EnrolDialog')));
      await devices.enrolDialog.locator('button.mr-btn--close').click();

      // Retired (/) and NotFound routes via static SPA server on a fresh context
      const staticSrv = await startStaticCspServer();
      const staticPerson = await people.create('StaticAudit');
      try {
        await staticPerson.page.addInitScript(() => {
          localStorage.setItem('meshrooms:locale', 'en-XA');
        });
        const staticGuards = await attachGuards(staticPerson.page, staticSrv.origin);
        await staticPerson.page.goto(`${staticSrv.origin}/`);
        await expect(staticPerson.page.locator('mr-retired')).toBeVisible();
        allLeaks.push(...(await collectPseudoLeaks(staticPerson.page, 'Retired')));

        await staticPerson.page.goto(`${staticSrv.origin}/unknown-i18n-audit-route`);
        await expect(staticPerson.page.locator('mr-not-found')).toBeVisible();
        allLeaks.push(...(await collectPseudoLeaks(staticPerson.page, 'NotFound')));
        await staticGuards.assertClean();
      } finally {
        await staticSrv.close();
      }

      expect(allLeaks, 'Unlocalized strings outside ⟦⟧ detected in en-XA').toEqual([]);
      await guards.assertClean();
      await guestGuards.assertClean();
    } finally {
      agents.stopAll();
    }
  });

  test('renders zero English leak phrases and zero missing-key warnings in pt-BR across routes and dialogs', async ({
    page,
    people,
    relayCoordinator,
  }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => {
      localStorage.setItem('meshrooms:locale', 'pt-BR');
    });
    const guards = await attachGuards(page, relayCoordinator.origin);
    const guest = await people.create('Guest');
    await guest.page.addInitScript(() => {
      localStorage.setItem('meshrooms:locale', 'pt-BR');
    });
    const guestGuards = await attachGuards(guest.page, relayCoordinator.origin);

    const agents = new AgentFactory();
    const leaks: string[] = [];
    try {
      const home = new RoomsHomePage(page);
      const lobby = new LobbyPage(guest.page);
      const room = new RoomPageObject(page);
      const shell = new ShellPage(page);
      const composer = new ComposerPage(page);
      const pane = new SidePanePage(page);
      const work = new ThisWorkPage(page);
      const settings = new RoomSettingsPageObject(page);
      const files = new FilesPage(page);
      const decisions = new DecisionsPage(page);
      const board = new BoardPage(page);
      const invite = new InviteDialogPageObject(page);
      const mesh = new MeshDialogPageObject(page);
      const devices = new DevicesPageObject(page);

      await home.goto(relayCoordinator.origin);
      await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
      await expect(home.heading()).toHaveText('Criar uma sala');
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'Home')));

      const roomId = await home.createRoom(FIXTURE_HOST, FIXTURE_ROOM);
      await expect(room.title()).toHaveText(FIXTURE_ROOM);
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'Room')));

      await guest.page.goto(`${relayCoordinator.origin}/r/${roomId}`);
      await expect(lobby.nameInput()).toBeVisible({ timeout: 15_000 });
      leaks.push(...(await collectPtBrEnglishLeaks(guest.page, 'Lobby')));
      await lobby.requestJoin(FIXTURE_GUEST);
      await expect(lobby.subheading()).toHaveText('Aguardando aprovação', { timeout: 15_000 });
      leaks.push(...(await collectPtBrEnglishLeaks(guest.page, 'Lobby waiting')));

      await composer.sendMessage(FIXTURE_MSG);

      await room.inviteButton().click();
      await expect(invite.dialog()).toBeVisible();
      for (const tab of [/pessoa/i, /agente/i]) {
        await invite.selectTab(tab);
        leaks.push(...(await collectPtBrEnglishLeaks(page, `Invite-${tab.source}`)));
      }
      await invite.selectTab(/agente/i);
      const link = await invite.createAgentInvite(FIXTURE_AGENT);
      const match = /https?:\/\/[^\s'"]+\/agent\/[a-f0-9-]+#[A-Za-z0-9_=&-]+/.exec(link);
      expect(match).toBeTruthy();
      await invite.close();

      await page.locator('[data-connect-phone]:visible').first().click();
      await expect(page.locator('mr-phone-dialog')).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'ConnectPhone')));
      await page.locator('mr-phone-dialog button.mr-btn--close').click();

      const scripted = agents.create();
      await scripted.connect(match![0]);
      const meshReady = room.agentHere();
      await expect
        .poll(
          async () => {
            const admit = room.requestRow(FIXTURE_AGENT).locator('button.mr-room-requests__admit').first();
            if (await admit.isVisible().catch(() => false)) {
              await admit.click().catch(() => undefined);
            }
            return meshReady.isVisible();
          },
          { timeout: 15_000 },
        )
        .toBe(true);

      await room.openMesh();
      await expect(mesh.dialog()).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'Mesh')));
      await mesh.close();

      await room.openTasks();
      await expect(board.root()).toBeVisible();
      await board.newTaskInput().fill(FIXTURE_TASK);
      await board.addTaskButton().click();
      await expect(board.taskCard(FIXTURE_TASK)).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'TaskBoard')));

      await board.advanceButton(FIXTURE_TASK).click();
      await room.openWork();
      await expect(pane.workingRow(FIXTURE_TASK)).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'WorkHome')));
      await pane.workingRow(FIXTURE_TASK).click();
      await expect(work.taskDetail()).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'TaskDetail')));

      await room.openFiles();
      await expect(files.shared()).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'Files')));

      await room.openSettings();
      for (const tab of ROOM_SETTINGS_TABS) {
        await settings.show(tab);
        leaks.push(...(await collectPtBrEnglishLeaks(page, `RoomSettings-${tab}`)));
      }
      await settings.close();

      await room.openDecisions();
      await expect(decisions.panel()).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'Decisions')));
      await decisions.closeButton().click();

      await shell.preferencesButton().click();
      await expect(page.locator('mr-settings-dialog')).toBeVisible();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'SelfCard')));
      await page.keyboard.press('Escape');

      await devices.goto(relayCoordinator.origin);
      await expect(devices.heading).toHaveText('Dispositivos');
      leaks.push(...(await collectPtBrEnglishLeaks(page, '/devices')));
      await devices.openEnrolDialog();
      leaks.push(...(await collectPtBrEnglishLeaks(page, 'EnrolDialog')));
      await devices.enrolDialog.locator('button.mr-btn--close').click();

      const staticSrv = await startStaticCspServer();
      const staticPerson = await people.create('StaticAuditPt');
      try {
        await staticPerson.page.addInitScript(() => {
          localStorage.setItem('meshrooms:locale', 'pt-BR');
        });
        const staticGuards = await attachGuards(staticPerson.page, staticSrv.origin);
        await staticPerson.page.goto(`${staticSrv.origin}/`);
        await expect(staticPerson.page.locator('mr-retired')).toBeVisible();
        leaks.push(...(await collectPtBrEnglishLeaks(staticPerson.page, 'Retired')));

        await staticPerson.page.goto(`${staticSrv.origin}/unknown-i18n-audit-route`);
        await expect(staticPerson.page.locator('mr-not-found')).toBeVisible();
        leaks.push(...(await collectPtBrEnglishLeaks(staticPerson.page, 'NotFound')));
        await staticGuards.assertClean();
      } finally {
        await staticSrv.close();
      }

      expect(leaks, 'Unlocalized English phrases detected in pt-BR').toEqual([]);
      await guards.assertClean();
      await guestGuards.assertClean();
    } finally {
      agents.stopAll();
    }
  });
});
