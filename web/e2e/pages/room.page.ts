import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class RoomPageObject {
  constructor(private readonly page: Page) {}

  header(): Locator {
    return this.page.locator('mr-room-header');
  }

  title(): Locator {
    return this.page.locator('mr-room-header .mr-room-title__text');
  }

  /** The room's name: a button that opens the room's options (renaming it, for the host). */
  titleButton(): Locator {
    return this.page.locator('mr-room-header .mr-room-title__btn');
  }

  roomOptions(): Locator {
    return this.page.getByRole('dialog', { name: /^(?:Room options|Opções da sala)$/ });
  }

  subtitle(): Locator {
    return this.page.locator('mr-room-header .mr-room-header__subtitle');
  }

  decisionsToggle(): Locator {
    return this.page.locator('mr-room-header button[aria-controls="browser-decisions"]');
  }

  tasksToggle(): Locator {
    return this.page.locator('mr-room-header button[aria-controls="task-board"]');
  }

  detailsToggle(): Locator {
    return this.page.locator('mr-room-header button[aria-controls="browser-room-details"]');
  }

  inviteButton(): Locator {
    // The header also has the Needs-you bell, which opens a dialog too: pick Invite by its own class.
    return this.page.locator('mr-room-header button.mr-room-header__invite');
  }

  backToRoomsLink(): Locator {
    return this.page.locator('mr-room-header a.mr-room-header__back');
  }

  actionsMenuTrigger(): Locator {
    return this.page.locator('mr-room-actions-menu button[mrMenuTrigger]');
  }

  actionsMenu(): Locator {
    return this.page.getByRole('menu');
  }

  requestsSection(): Locator {
    return this.page.locator('.mr-room-requests');
  }

  requestRow(name?: string): Locator {
    const rows = this.requestsSection().locator('.mr-room-requests__row');
    return name ? rows.filter({ hasText: new RegExp(escapeRegex(name)) }).first() : rows.first();
  }

  admitButton(name?: string): Locator {
    return this.requestRow(name).getByRole('button', { name: /^(?:Admit|Admitir)$/i });
  }

  declineButton(name?: string): Locator {
    return this.requestRow(name).getByRole('button', { name: /^(?:Decline|Recusar)$/i });
  }

  declineAndBlockButton(name?: string): Locator {
    return this.requestRow(name).getByRole('button', {
      name: /^(?:Decline & block|Recusar e bloquear)$/i,
    });
  }

  sidePanel(): Locator {
    return this.page.locator('mr-side-pane');
  }

  async openDecisions(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.decisionsToggle().isVisible()) {
      await this.decisionsToggle().click();
      return;
    }
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Decisions|Decisões)/i }).click();
  }

  async openTasks(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.tasksToggle().isVisible()) {
      await this.tasksToggle().click();
      return;
    }
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Tasks|Tarefas)/i }).click();
  }

  async openDetails(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.detailsToggle().isVisible()) {
      await this.detailsToggle().click();
      return;
    }
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Room details|Detalhes da sala)/i }).click();
  }

  async openThisWork(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    // Only the phone's menu lists This work: the wide one keeps what the bar leaves out (phone, Mesh, desktop app).
    if (/\bis-compact\b/.test((await this.header().getAttribute('class')) ?? '')) {
      await this.actionsMenuTrigger().click();
      await this.actionsMenu().getByRole('menuitem', { name: /^(?:This work|Este trabalho)/i }).click();
      return;
    }
    if (!(await this.sidePanel().isVisible())) {
      await this.detailsToggle().click();
      await this.sidePanel().waitFor({ state: 'visible' });
    }
    await this.page.locator('mr-side-pane mr-pane-switch button').first().click();
  }

  async openMesh(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    const stripBtn = this.page.locator('mr-agent-strip button.mr-agent-strip__roster');
    if (await stripBtn.isVisible()) {
      await stripBtn.click();
      return;
    }
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Mesh|Malha)/i }).click();
  }
}
