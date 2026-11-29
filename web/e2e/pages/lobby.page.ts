import type { Locator, Page } from '@playwright/test';

export class LobbyPage {
  constructor(private readonly page: Page) {}

  host(): Locator {
    return this.page.locator('mr-lobby');
  }

  heading(): Locator {
    return this.page.locator('mr-lobby h1');
  }

  subheading(): Locator {
    return this.page.locator('mr-lobby h2');
  }

  nameInput(): Locator {
    return this.page.locator('mr-lobby input');
  }

  askToJoinButton(): Locator {
    return this.page.locator('mr-lobby button[type="submit"]');
  }

  existingIdentityButton(): Locator {
    return this.page
      .locator('mr-lobby button')
      .filter({ hasText: /existing identity|identidade existente/i });
  }

  cancelRequestButton(): Locator {
    return this.page
      .locator('mr-lobby button')
      .filter({ hasText: /Cancel request|Cancelar pedido/i });
  }

  hostOfflineNotice(): Locator {
    return this.page.locator('mr-lobby .mr-notice--warn');
  }

  companionCode(): Locator {
    return this.page.locator('mr-lobby code[mrCode]');
  }

  async requestJoin(name: string): Promise<void> {
    await this.nameInput().fill(name);
    await this.askToJoinButton().click();
  }
}
