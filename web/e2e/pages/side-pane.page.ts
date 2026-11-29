import type { Locator, Page } from '@playwright/test';

export class SidePanePage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('#browser-room-details');
  }

  paneSwitch(): Locator {
    return this.root().locator('mr-pane-switch');
  }

  thisWorkTab(): Locator {
    return this.paneSwitch().getByRole('tab', { name: /^(?:This work|Este trabalho)$/i });
  }

  roomDetailsTab(): Locator {
    return this.paneSwitch().getByRole('tab', { name: /^(?:Room details|Detalhes da sala)$/i });
  }

  inviteButton(): Locator {
    return this.root().getByRole('button', { name: /^(?:\+ Invite|\+ Convidar)$/i });
  }

  closeButton(): Locator {
    return this.root().getByRole('button', {
      name: /^(?:Close this work|Close room details|Fechar este trabalho|Fechar detalhes da sala)$/i,
    });
  }

  workPanel(): Locator {
    return this.root().locator('#pane-panel-work');
  }

  roomPanel(): Locator {
    return this.root().locator('#pane-panel-room');
  }
}
