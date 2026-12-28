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

  /** With history for newcomers off, the host's box sharing the room's documents and canvas with a new member. */
  shareWorkspaceBox(name?: string): Locator {
    return this.requestRow(name).getByRole('checkbox');
  }

  /** Admits a new member and shares the room's documents and canvas with it (the box is there with history off). */
  async admitSharing(name?: string): Promise<void> {
    await this.shareWorkspaceBox(name).check();
    await this.admitButton(name).click();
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
    return this.page.locator('mr-side-pane:not([hidden])');
  }

  /** A tab of the phone's row of room views, under the header: the conversation, or a panel over it. */
  viewTab(view: 'chat' | 'work' | 'tasks' | 'decisions' | 'documents' | 'canvas' | 'details'): Locator {
    return this.page.locator(`mr-room-views [data-view="${view}"]`);
  }

  /** Shows a view from the phone's row; false where there is no such row (wider layouts). */
  private async showView(view: Parameters<RoomPageObject['viewTab']>[0]): Promise<boolean> {
    const tab = this.viewTab(view);
    if (!(await tab.isVisible())) return false;
    await tab.click();
    return true;
  }

  /** Back to the conversation: the phone's Chat tab, or the open panel's close button on wider layouts. */
  async closePanel(): Promise<void> {
    if (await this.showView('chat')) return;
    await this.page.locator('.mr-room-workspace button.mr-btn--close:visible').first().click();
  }

  async openDecisions(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.decisionsToggle().isVisible()) {
      await this.decisionsToggle().click();
      return;
    }
    if (await this.showView('decisions')) return;
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Decisions|Decisões)/i }).click();
  }

  async openTasks(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.tasksToggle().isVisible()) {
      await this.tasksToggle().click();
      return;
    }
    if (await this.showView('tasks')) return;
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Tasks|Tarefas)/i }).click();
  }

  async openDetails(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.detailsToggle().isVisible()) {
      await this.detailsToggle().click();
      return;
    }
    if (await this.showView('details')) return;
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().getByRole('menuitem', { name: /^(?:Room details|Detalhes da sala)/i }).click();
  }

  async openThisWork(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.showView('work')) return;
    // A narrow room pane's menu lists This work: the wide one keeps what the bar leaves out (phone, Mesh, desktop app).
    if (/\bis-compact\b/.test((await this.header().getAttribute('class')) ?? '')) {
      await this.actionsMenuTrigger().click();
      await this.actionsMenu().getByRole('menuitem', { name: /^(?:This work|Este trabalho)/i }).click();
      return;
    }
    if (!(await this.sidePanel().isVisible())) {
      await this.detailsToggle().click();
      await this.sidePanel().waitFor({ state: 'visible' });
    }
    await this.sidePanel().locator('mr-pane-switch button').first().click();
  }

  async openMesh(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    const headerMeshBtn = this.page.locator('mr-room-header button.mesh-toggle');
    if (await headerMeshBtn.isVisible()) {
      await headerMeshBtn.click();
      return;
    }
    const stripBtn = this.page.locator('mr-agent-strip button.mr-agent-strip__roster').first();
    if (await stripBtn.isVisible()) {
      await stripBtn.click();
      return;
    }
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().locator('button[value="mesh"]').click();
  }
}
