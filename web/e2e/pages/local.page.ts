import type { Locator, Page } from '@playwright/test';

export class LocalAgentsPageObject {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-local-agents');
  }

  rows(): Locator {
    return this.root().locator('li[mrLocalAgent]');
  }

  row(name: string): Locator {
    return this.rows().filter({ hasText: name });
  }

  newAgentButton(): Locator {
    return this.root().locator('.mr-local-agents__new button');
  }

  newAgentDialog(): Locator {
    return this.page.locator('mr-new-agent-dialog');
  }

  appChoices(): Locator {
    return this.newAgentDialog().locator('[role="option"]');
  }

  async openNewAgentDialog(): Promise<void> {
    if (!(await this.newAgentDialog().isVisible())) {
      await this.newAgentButton().click();
    }
  }

  async selectApp(label: string): Promise<void> {
    await this.appChoices().filter({ hasText: label }).click();
  }

  async createAgent(name: string, appLabel?: string): Promise<void> {
    await this.openNewAgentDialog();
    await this.newAgentDialog().locator('input[name="agent-name"]').fill(name);
    if (appLabel) {
      await this.selectApp(appLabel);
    }
    await this.newAgentDialog().locator('button[type="submit"]').click();
  }
}
