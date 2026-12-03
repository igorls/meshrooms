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
    return this.page.locator('mr-create-room [data-create-field="name"]');
  }

  titleInput(): Locator {
    return this.page.locator('mr-create-room [data-create-field="title"]');
  }

  inviteInput(): Locator {
    return this.page.locator('mr-create-room [data-create-field="invite"]');
  }

  /** Continue on a question of the first-run flow, Create room on its last one and on the form. */
  createButton(): Locator {
    return this.page.locator('mr-create-room button[type="submit"]');
  }

  /** Back to the question before, in the first-run flow. */
  backButton(): Locator {
    return this.page.locator('mr-create-room [data-create-back]');
  }

  /**
   * Creates a room from the rooms page: through the questions, one at a time, before there is a room, and through the
   * dashed row's form (opened if it is closed) once there is one.
   */
  async createRoom(name: string, title: string, options: { keepInvite?: boolean } = {}): Promise<string> {
    const form = this.page.locator('mr-create-room').first();
    await form.waitFor({ state: 'attached' });
    const first = (await this.page.locator('mr-recent-rooms').count()) === 0;
    if (await form.evaluate(el => el.classList.contains('is-steps'))) {
      // A name already known starts the flow at the room's name.
      if (!(await this.nameInput().isVisible())) await this.backButton().click();
      await this.nameInput().fill(name);
      await this.nameInput().press('Enter');
      await this.titleInput().fill(title);
    } else {
      if (!(await this.nameInput().isVisible())) await this.page.locator('.mr-home__create-summary').click();
      await this.nameInput().fill(name);
      await this.titleInput().fill(title);
    }
    await this.createButton().click();
    await this.page.waitForURL(/\/r\/[a-f0-9-]{36}$/);
    if (first && !options.keepInvite) await this.closeOfferedInvite();
    const match = /\/r\/([a-f0-9-]{36})$/.exec(new URL(this.page.url()).pathname);
    expect(match).toBeTruthy();
    return match![1];
  }

  /** A person's first room opens its invite dialog once, by itself. Specs that are not about that close it. */
  async closeOfferedInvite(): Promise<void> {
    const dialog = this.page.locator('dialog[mrDialog]').filter({ has: this.page.locator('mr-invite-dialog') });
    await dialog.waitFor({ state: 'visible', timeout: 15_000 });
    await dialog.locator('button.mr-btn--close').click();
    await dialog.waitFor({ state: 'hidden' });
  }

  recentRoomLink(title: string): Locator {
    return this.page.locator('mr-recent-rooms').getByRole('link', {
      name: new RegExp(escapeRegex(title)),
    });
  }

  phoneCodeSummary(): Locator {
    return this.page.locator('mr-phone-code-entry summary');
  }

  /** Settings: at the foot of the rail, or at the foot of the page on a phone, which has no rail. */
  settingsButton(): Locator {
    return this.page.locator('[data-settings]:visible');
  }

  desktopNudge(): Locator {
    return this.page.locator('#desktop-app');
  }

  localeCombobox(): Locator {
    return this.page.locator('mr-locale-picker').getByRole('combobox').first();
  }

  themeCombobox(): Locator {
    return this.page.locator('mr-theme-picker').getByRole('combobox').first();
  }
}
