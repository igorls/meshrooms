import type { Locator, Page } from '@playwright/test';

export class PhonePairingPageObject {
  constructor(private readonly page: Page) {}

  dialog(): Locator {
    return this.page.locator('dialog[mrDialog]').filter({ has: this.page.locator('mr-phone-dialog') });
  }

  pairingRoot(): Locator {
    return this.page.locator('mr-phone-pairing');
  }

  async close(): Promise<void> {
    await this.dialog().locator('button.mr-btn--close').click();
  }

  codeEntryRoot(): Locator {
    return this.page.locator('mr-phone-code-entry');
  }

  landingRoot(): Locator {
    return this.page.locator('mr-phone-landing');
  }

  desktopPairingRoot(): Locator {
    return this.page.locator('mr-desktop-pairing');
  }

  historyPairingRoot(): Locator {
    return this.page.locator('mr-history-pairing');
  }

  qrCode(): Locator {
    return this.pairingRoot().locator('svg[mrQrCode]');
  }

  async switchToTypedCode(): Promise<string> {
    await this.pairingRoot().getByRole('button', { name: /Type a code|Digitar um código/ }).click();
    const offer = this.pairingRoot().locator('code[mrCode], output[mrCode]');
    await offer.waitFor({ state: 'visible' });
    return ((await offer.textContent()) ?? '').trim();
  }

  async submitTypedCode(code: string): Promise<void> {
    await this.codeEntryRoot().locator('input').fill(code);
    await this.codeEntryRoot().locator('button[type="submit"]').click();
  }

  async confirmDesktopPairing(): Promise<void> {
    await this.desktopPairingRoot().locator('[data-desktop-pairing-confirm]').click();
  }
}
