import type { Locator, Page } from '@playwright/test';

export class NeedsYouPageObject {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-needs-you');
  }

  chips(): Locator {
    return this.root().locator('mr-attention-chip button');
  }

  chip(text: string): Locator {
    return this.chips().filter({ hasText: text });
  }

  clearAllButton(): Locator {
    return this.root().locator('button.mr-needs-you__clear');
  }

  liveStatus(): Locator {
    return this.root().locator('[aria-live="polite"]');
  }

  async clearAll(): Promise<void> {
    await this.clearAllButton().click();
  }
}
