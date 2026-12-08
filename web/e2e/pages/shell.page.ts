import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class ShellPage {
  constructor(private readonly page: Page) {}

  rail(): Locator {
    return this.page.locator('aside.mr-shell__rail');
  }

  host(): Locator {
    return this.page.locator('mr-rooms-shell');
  }

  roomNav(): Locator {
    return this.page.locator('#browser-room-nav');
  }

  roomLink(title: string): Locator {
    return this.roomNav().getByRole('link', { name: new RegExp(escapeRegex(title)) });
  }

  railToggle(): Locator {
    return this.page.locator('.mr-shell__rail-toggle');
  }

  mobileRoomsBar(): Locator {
    return this.page.locator('mr-mobile-rooms-bar');
  }

  devicesLink(): Locator {
    return this.roomNav().getByRole('link', { name: /^(Devices|Dispositivos)$/ });
  }

  /** The desktop app's entry in the same place: this computer's agent apps. */
  agentAppsLink(): Locator {
    return this.roomNav().getByRole('link', { name: /^(Agent apps|Aplicativos de agente)$/ });
  }

  mobileDevicesLink(): Locator {
    return this.mobileRoomsBar().getByRole('link', { name: /^(Devices|Dispositivos)$/ });
  }

  /** Create a room in the rail (wide) or at the end of the phone's rooms bar. */
  createRoomButton(): Locator {
    return this.page.locator('[data-create-room]:visible');
  }

  createRoomDialog(): Locator {
    return this.page.locator('dialog[mrDialog]').filter({ has: this.page.locator('mr-create-room-dialog') });
  }

  selfCard(): Locator {
    return this.page.locator('mr-self-card');
  }

  /** Settings, at the foot of the rail: on the self card, or on their own before there is one. */
  preferencesButton(): Locator {
    return this.rail().locator('[data-settings]:visible');
  }

  settingsDialog(): Locator {
    return this.page.locator('mr-settings-dialog');
  }

  localeCombobox(): Locator {
    return this.page.locator('mr-locale-picker').getByRole('combobox').first();
  }

  themeCombobox(): Locator {
    return this.page.locator('mr-theme-picker').getByRole('combobox').first();
  }

  bannerStack(): Locator {
    return this.page.locator('mr-banner-stack');
  }

  joinAlertBanner(): Locator {
    return this.bannerStack().locator('.mr-notice--info');
  }

  upgradeBanner(): Locator {
    return this.bannerStack().locator('.mr-notice--upgrade');
  }

  recoveryBanner(): Locator {
    return this.bannerStack().locator('.mr-notice--recovery');
  }
}
