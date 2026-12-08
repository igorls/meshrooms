import type { Locator, Page } from '@playwright/test';

export class InviteDialogPageObject {
  constructor(private readonly page: Page) {}

  dialog(): Locator {
    return this.page.locator('dialog[mrDialog]').filter({ has: this.page.locator('mr-invite-dialog') });
  }

  tabs(): Locator {
    return this.dialog().locator('mr-tab-switch');
  }

  stagePanels(): Locator {
    return this.dialog().locator('.mr-invite-stage__panel');
  }

  personPanel(): Locator {
    return this.dialog().locator('mr-person-invite');
  }

  agentPanel(): Locator {
    return this.dialog().locator('mr-agent-invite');
  }

  harnessChips(): Locator {
    return this.agentPanel().locator('[ngOption]');
  }

  async selectTab(name: string | RegExp): Promise<void> {
    await this.tabs().getByRole('tab', { name }).click();
  }

  async selectHarness(name: string): Promise<void> {
    await this.harnessChips().filter({ hasText: name }).click();
  }

  async createAgentInvite(agentName?: string): Promise<string> {
    if (agentName !== undefined) {
      await this.agentPanel().locator('input[type="text"]').fill(agentName);
    }
    await this.agentPanel().locator('button[type="submit"]').click();
    const card = this.agentPanel().locator('mr-prompt-card');
    await card.waitFor({ state: 'visible' });
    // The card shows a preview cut at 140 characters (ending in …) until it is expanded: take the whole prompt, as a
    // person does, so its link keeps the secret after the token (`#<token>&k=<link secret>&h=<host pin>`).
    const expand = card.locator('.mr-prompt-card__body button').first();
    if (await expand.isVisible()) {
      await expand.click();
      await card.locator('.mr-prompt-card__code').filter({ hasNotText: '…' }).waitFor({ state: 'visible' });
    }
    return (await card.locator('.mr-prompt-card__code').textContent()) ?? '';
  }

  async close(): Promise<void> {
    await this.dialog().locator('button.mr-btn--close').click();
  }
}
