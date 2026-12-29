import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type RoomSettingsTab = 'general' | 'members' | 'notifications' | 'rules' | 'you';

export const ROOM_SETTINGS_TABS: readonly RoomSettingsTab[] = ['general', 'members', 'notifications', 'rules', 'you'];

/** The Room settings dialog. `RoomPageObject.openSettings` and `openMembers` open it. */
export class RoomSettingsPageObject {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-room-settings-dialog');
  }

  tabList(): Locator {
    return this.root().getByRole('tablist');
  }

  tab(name: RoomSettingsTab): Locator {
    return this.root().locator(`[data-room-settings-tab="${name}"]`);
  }

  /** The page shown, once it is `name`. */
  pageOf(name: RoomSettingsTab): Locator {
    return this.root().locator(`[data-room-settings-page="${name}"]`);
  }

  async show(name: RoomSettingsTab): Promise<void> {
    await this.tab(name).click();
    await this.pageOf(name).waitFor({ state: 'visible' });
  }

  /** One close button is drawn for the dialog and one for the phone's sheet: the one in sight. */
  closeButton(): Locator {
    return this.root().locator('.mr-room-settings__close:visible');
  }

  async close(): Promise<void> {
    await this.closeButton().click();
    await this.root().waitFor({ state: 'detached' });
  }

  nameInput(): Locator {
    return this.root().locator('[data-room-name]');
  }

  saveNameButton(): Locator {
    return this.root().locator('[data-room-name-save]');
  }

  personRows(): Locator {
    return this.root().locator('mr-person-row');
  }

  agentRows(): Locator {
    return this.root().locator('mr-agent-row');
  }

  memberMenuTrigger(memberName: string): Locator {
    return this.root().getByRole('button', {
      name: new RegExp(`^(?:Actions for|Ações para) ${escapeRegex(memberName)}$`),
    });
  }

  inlineConfirm(): Locator {
    return this.root().locator('mr-inline-confirm');
  }

  floorOption(label: string): Locator {
    return this.root().locator('.mr-floor-control__option', {
      hasText: new RegExp(escapeRegex(label)),
    });
  }

  rulesSummary(): Locator {
    return this.root().locator('.mr-rules-tab__summary li');
  }

  deleteRoomButton(): Locator {
    return this.root().getByRole('button', { name: /^(?:Delete room|Excluir sala)$/i });
  }

  deviceCodeInput(): Locator {
    return this.root().locator('#mr-device-code-input');
  }

  leaveRoomButton(): Locator {
    return this.root().locator('#browser-leave-room-btn');
  }
}
