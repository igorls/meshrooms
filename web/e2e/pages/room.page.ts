import type { Locator, Page } from '@playwright/test';
import { RoomSettingsPageObject, type RoomSettingsTab } from './room-settings.page';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type WorkSectionName = 'decisions' | 'tasks' | 'documents' | 'canvas';

export class RoomPageObject {
  constructor(private readonly page: Page) {}

  header(): Locator {
    return this.page.locator('mr-room-header');
  }

  title(): Locator {
    return this.page.locator('mr-room-header .mr-room-header__name-text');
  }

  /** The room's name: a button that opens Room settings. */
  titleButton(): Locator {
    return this.page.locator('mr-room-header [data-room-settings]');
  }

  /** The Members button, where the layout has one: a phone has Members in the header's menu. */
  membersButton(): Locator {
    return this.page.locator('mr-room-header [data-room-members]');
  }

  subtitle(): Locator {
    return this.page.locator('mr-room-header .mr-room-header__subtitle');
  }

  /** The button that opens and closes the Work panel, where the layout has one. */
  workToggle(): Locator {
    return this.page.locator('mr-room-header [data-room-work]');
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

  /** The host's box sharing all of the room's documents and canvas with a new member. */
  shareWorkspaceBox(name?: string): Locator {
    return this.requestRow(name).locator('[data-share-workspace]').getByRole('checkbox');
  }

  /** The host's box sharing the room's earlier messages, tasks and decisions with a new member. */
  shareHistoryBox(name?: string): Locator {
    return this.requestRow(name).locator('[data-share-history]').getByRole('checkbox');
  }

  /** Admits a new member and shares the room's documents and canvas with it. */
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

  /** The Work panel, on whichever page: its first page and each section are one panel to the person. */
  sidePanel(): Locator {
    return this.page.locator('.mr-room-workspace').locator(
      // One on its way out is still drawn, and marked hidden.
      [
        '#browser-work:not([hidden])',
        'mr-task-board:not([hidden]) > #task-board',
        '#browser-decisions:not([hidden])',
        '#browser-documents:not([hidden])',
        'mr-canvas-panel:not([hidden]) > #browser-canvas',
      ].join(', ')
    );
  }

  /** The panel's title, which lists its sections. */
  sectionsMenuTrigger(): Locator {
    return this.sidePanel().locator('[data-work-sections]');
  }

  /** A tab of the phone's row of room views, under the header: the conversation, or a page of Work over it. */
  viewTab(view: 'chat' | 'home' | WorkSectionName): Locator {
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

  /** Opens the Work panel if it is closed, on whichever page it opens. A new room on a wide window has it open. */
  private async openPanel(): Promise<void> {
    if (await this.workToggle().isVisible()) {
      if ((await this.workToggle().getAttribute('aria-expanded')) !== 'true') await this.workToggle().click();
    } else if (!(await this.sidePanel().isVisible())) {
      // A narrow room pane keeps Work in the header's menu.
      await this.actionsMenuTrigger().click();
      await this.actionsMenu().getByRole('menuitem', { name: /^(?:Activity|Atividade)$/i }).click();
    }
    await this.sidePanel().waitFor({ state: 'visible' });
  }

  /** The Work panel's first page. */
  async openWork(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.showView('home')) return;
    await this.openPanel();
    const home = this.page.locator('#browser-work:not([hidden]) mr-work-home');
    const back = this.sidePanel().locator('[data-work-back]');
    await home.or(back).first().waitFor({ state: 'visible' });
    // From one task the arrow leads to its section, and from there to the first page.
    for (let step = 0; step < 2 && !(await home.isVisible()); step++) {
      await back.click();
      await home.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => undefined);
    }
    await this.panelSettled();
  }

  /** From one page of the panel to another the old one dissolves off the new: waits until only the new one is drawn. */
  private async panelSettled(): Promise<void> {
    await this.page.evaluate(() =>
      Promise.all(
        [...document.querySelectorAll('.mr-room-workspace > *, .mr-room-workspace > * > aside')]
          .flatMap(el => el.getAnimations())
          .filter(a => a.effect?.getTiming().iterations !== Infinity)
          .map(a => a.finished.catch(() => undefined))
      )
    );
  }

  /** A section of the Work panel, from its first page or from the title of the section that is open. */
  async openSection(section: WorkSectionName): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.showView(section)) return;
    await this.openPanel();
    const row = this.page.locator(`#browser-work:not([hidden]) mr-work-home [data-work-section="${section}"]`);
    const title = this.sectionsMenuTrigger();
    await row.or(title).first().waitFor({ state: 'visible' });
    if (await row.isVisible()) {
      await row.click();
    } else {
      await title.click();
      await this.actionsMenu().locator(`[data-work-section="${section}"]`).click();
    }
    await row.waitFor({ state: 'hidden' });
    await this.panelSettled();
  }

  async openDecisions(): Promise<void> {
    await this.openSection('decisions');
  }

  async openTasks(): Promise<void> {
    await this.openSection('tasks');
  }

  async openFiles(): Promise<void> {
    await this.openSection('documents');
  }

  async openCanvas(): Promise<void> {
    await this.openSection('canvas');
  }

  /** Room settings, on one of its pages; a dialog that is open already only changes page. */
  async openSettings(tab: RoomSettingsTab = 'general'): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    const settings = new RoomSettingsPageObject(this.page);
    if (!(await settings.root().isVisible())) await this.titleButton().click();
    await settings.show(tab);
  }

  /** Room settings on Members, from the header's own way there. */
  async openMembers(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    if (await this.membersButton().isVisible()) {
      await this.membersButton().click();
    } else {
      await this.actionsMenuTrigger().click();
      await this.actionsMenu().locator('button[value="members"]').click();
    }
    await new RoomSettingsPageObject(this.page).pageOf('members').waitFor({ state: 'visible' });
  }

  /** An agent's face where the layout shows who is here: on the Members button, or over the conversation on a phone. */
  agentHere(): Locator {
    return this.page
      .locator('mr-agent-strip button.mr-agent-strip__roster, mr-room-header .mr-room-header__faces .mr-avatar--agent')
      .first();
  }

  async openMesh(): Promise<void> {
    await this.header().waitFor({ state: 'visible' });
    const stripBtn = this.page.locator('mr-agent-strip button.mr-agent-strip__roster').first();
    if (await stripBtn.isVisible()) {
      await stripBtn.click();
      return;
    }
    await this.actionsMenuTrigger().click();
    await this.actionsMenu().locator('button[value="mesh"]').click();
  }
}
