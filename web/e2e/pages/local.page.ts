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

  newAgentDisclosure(): Locator {
    return this.root().locator('mr-new-agent-form details');
  }

  harnessSelectTrigger(): Locator {
    return this.root().locator('mr-new-agent-form mr-select [role="combobox"]');
  }

  async openNewAgentForm(): Promise<void> {
    const details = this.newAgentDisclosure();
    if (!(await details.evaluate(el => (el as HTMLDetailsElement).open))) {
      await details.locator('summary').click();
    }
  }

  async selectHarness(optionText: string): Promise<void> {
    await this.harnessSelectTrigger().click();
    await this.page.locator('[role="listbox"] [role="option"]').filter({ hasText: optionText }).click();
  }

  async createAgent(name: string, harnessLabel?: string): Promise<void> {
    await this.openNewAgentForm();
    await this.root().locator('mr-new-agent-form input[required]').fill(name);
    if (harnessLabel) {
      await this.selectHarness(harnessLabel);
    }
    await this.root().locator('mr-new-agent-form button[type="submit"]').click();
  }
}
