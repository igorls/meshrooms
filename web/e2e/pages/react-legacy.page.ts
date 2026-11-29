import { expect, type Locator, type Page } from '@playwright/test';

/** The frozen React UI (`dist/` from `bun run build`, `MESHROOMS_UI=react`), used by the compat and rollback specs only. */
export class ReactLegacyPage {
  constructor(private readonly page: Page) {}

  title(): Locator {
    return this.page.locator('.browser-room-heading h1');
  }

  messages(): Locator {
    return this.page.locator('article.browser-message');
  }

  messageByText(text: string): Locator {
    return this.messages().filter({ hasText: text });
  }

  composer(): Locator {
    return this.page.locator('#browser-message');
  }

  sendButton(): Locator {
    return this.page.locator('.browser-composer button.browser-send');
  }

  detailsToggle(): Locator {
    return this.page.locator('.browser-room-actions button[aria-controls="browser-room-details"]');
  }

  detailsPane(): Locator {
    return this.page.locator('#browser-room-details');
  }

  detailsTab(id: 'members' | 'shared' | 'rules' | 'you'): Locator {
    return this.page.locator(`#details-tab-${id}`);
  }

  railToggle(): Locator {
    return this.page.locator('.browser-rail-toggle');
  }

  async createRoom(origin: string, name: string, title: string): Promise<string> {
    await this.page.goto(`${origin}/rooms`);
    await this.page.getByLabel('Your name', { exact: true }).fill(name);
    await this.page.getByLabel('Room name', { exact: true }).fill(title);
    await this.page.getByRole('button', { name: 'Create room', exact: true }).click();
    await this.page.waitForURL(/\/r\/[a-f0-9-]{36}$/);
    await expect(this.title()).toHaveText(title, { timeout: 15_000 });
    return new URL(this.page.url()).pathname.split('/r/')[1]!;
  }

  async requestJoin(origin: string, roomId: string, name: string): Promise<void> {
    await this.page.goto(`${origin}/r/${roomId}`);
    await this.page.getByLabel('Your name', { exact: true }).fill(name);
    await this.page.getByRole('button', { name: 'Ask to join', exact: true }).click();
  }

  async admit(): Promise<void> {
    const admit = this.page.getByRole('button', { name: 'Admit', exact: true }).first();
    await admit.waitFor({ state: 'visible', timeout: 20_000 });
    await admit.click();
  }

  async send(text: string): Promise<void> {
    await expect(this.composer()).toBeEnabled({ timeout: 15_000 });
    await this.composer().fill(text);
    await expect(this.sendButton()).toBeEnabled();
    await this.sendButton().click();
    await expect(this.messageByText(text).first()).toBeVisible({ timeout: 15_000 });
  }
}
