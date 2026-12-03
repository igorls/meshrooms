import { expect, type Locator, type Page } from '@playwright/test';

export class ComposerPage {
  constructor(private readonly page: Page) {}

  host(): Locator {
    return this.page.locator('mr-composer');
  }

  input(): Locator {
    return this.page.locator('mr-composer mr-composer-core textarea');
  }

  sendButton(): Locator {
    return this.page.locator('mr-composer mr-composer-core button[type="submit"]');
  }

  attachButton(): Locator {
    return this.page
      .locator('mr-composer mr-composer-core button[type="button"]')
      .filter({ hasText: /Attach|Anexar/i });
  }

  decideButton(): Locator {
    return this.page
      .locator('mr-composer mr-composer-core button[type="button"]')
      .filter({ hasText: /Decide|Decidir/i });
  }

  compactMenuTrigger(): Locator {
    return this.page.locator('mr-compose-menu button[mrMenuTrigger]');
  }

  compactMenu(): Locator {
    return this.page.getByRole('menu');
  }

  fileInput(): Locator {
    return this.page.locator('mr-composer input[type="file"]:not([data-composer-direct-input])');
  }

  /** Send directly's file input: a file offered device to device. */
  directInput(): Locator {
    return this.page.locator('mr-composer input[data-composer-direct-input]');
  }

  pendingFiles(): Locator {
    return this.page.locator('mr-composer [mrPendingFiles] li');
  }

  replyDraft(): Locator {
    return this.page.locator('mr-reply-draft');
  }

  cancelReplyButton(): Locator {
    return this.replyDraft().locator('button');
  }

  decisionForm(): Locator {
    return this.page.locator('mr-decision-form');
  }

  visibilityNote(): Locator {
    return this.page.locator('mr-visibility-note');
  }

  connectionLine(): Locator {
    return this.page.locator('mr-connection-line');
  }

  mentionOptions(): Locator {
    return this.page.locator('.mr-mention-list [role="option"]');
  }

  taskMentionOptions(): Locator {
    return this.page.locator('.mr-task-mention-list [role="option"]');
  }

  async sendMessage(text: string): Promise<void> {
    const area = this.input();
    await expect(area).toBeEnabled();
    await area.fill(text);
    const btn = this.sendButton();
    await expect(btn).toBeEnabled();
    await btn.click();
  }
}
