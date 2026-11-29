import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class RoomDetailsPage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-room-details');
  }

  tabList(): Locator {
    return this.root().locator('.mr-room-details__tabs');
  }

  tab(name: 'Members' | 'Shared' | 'Rules' | 'You'): Locator {
    const ptNames: Record<typeof name, string> = {
      Members: 'Membros',
      Shared: 'Compartilhado',
      Rules: 'Regras',
      You: 'Você',
    };
    return this.tabList().getByRole('tab', {
      name: new RegExp(`^(?:${name}|${ptNames[name]})$`, 'i'),
    });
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

  sharedFileRows(): Locator {
    return this.root().locator('.mr-shared-tab__file');
  }

  repoInput(): Locator {
    return this.root().locator('#mr-repo-name');
  }

  pinRepoButton(): Locator {
    return this.root().locator('.mr-shared-tab__repo-form button[type="submit"]');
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

  notificationSelectTrigger(): Locator {
    return this.root().locator('mr-notification-level mr-select [role="combobox"], mr-notification-level mr-select button').first();
  }

  deviceCodeInput(): Locator {
    return this.root().locator('#mr-device-code-input');
  }

  leaveRoomButton(): Locator {
    return this.root().locator('#browser-leave-room-btn');
  }
}
