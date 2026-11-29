import { expect, type Locator, type Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class RoomsHomePage {
  constructor(private readonly page: Page) {}

  async goto(origin: string): Promise<void> {
    await this.page.goto(`${origin}/rooms`);
  }

  heading(): Locator {
    return this.page.locator('mr-rooms-home h1');
  }

  nameInput(): Locator {
    return this.page.locator('mr-create-room input').nth(0);
  }

  titleInput(): Locator {
    return this.page.locator('mr-create-room input').nth(1);
  }

  inviteInput(): Locator {
    return this.page.locator('mr-create-room input').nth(2);
  }

  createButton(): Locator {
    return this.page.locator('mr-create-room button[type="submit"]');
  }

  async createRoom(name: string, title: string): Promise<string> {
    await this.nameInput().fill(name);
    await this.titleInput().fill(title);
    await this.createButton().click();
    await this.page.waitForURL(/\/r\/[a-f0-9-]{36}$/);
    const match = /\/r\/([a-f0-9-]{36})$/.exec(new URL(this.page.url()).pathname);
    expect(match).toBeTruthy();
    return match![1];
  }

  recentRoomLink(title: string): Locator {
    return this.page.locator('mr-recent-rooms').getByRole('link', {
      name: new RegExp(escapeRegex(title)),
    });
  }

  phoneCodeSummary(): Locator {
    return this.page.locator('mr-phone-code-entry summary');
  }

  localeCombobox(): Locator {
    return this.page.locator('mr-locale-picker').getByRole('combobox').first();
  }

  themeCombobox(): Locator {
    return this.page.locator('mr-theme-picker').getByRole('combobox').first();
  }
}
