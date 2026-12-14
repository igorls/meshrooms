import type { Locator, Page } from '@playwright/test';

export class AgentStripPageObject {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-agent-strip:not(.roster-only)');
  }

  cards(): Locator {
    return this.root().locator('mr-agent-card');
  }

  card(name: string): Locator {
    return this.cards().filter({ hasText: name });
  }

  stackButton(): Locator {
    return this.page.locator('mr-agent-strip button.mr-agent-strip__roster').first();
  }

  zoomButtons(): Locator {
    return this.root().locator('mr-zoom-switch button');
  }

  async openMesh(): Promise<void> {
    await this.stackButton().click();
  }

  async selectZoom(label: string): Promise<void> {
    await this.root().locator('mr-zoom-switch').getByRole('button', { name: label }).click();
  }
}
