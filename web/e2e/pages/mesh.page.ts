import type { Locator, Page } from '@playwright/test';

export class MeshDialogPageObject {
  constructor(private readonly page: Page) {}

  dialog(): Locator {
    return this.page.locator('dialog[mrDialog]').filter({ has: this.page.locator('mr-mesh-dialog') });
  }

  stage(): Locator {
    return this.dialog().locator('mr-mesh-stage');
  }

  nodes(): Locator {
    return this.dialog().locator('button[mrMeshNode]');
  }

  node(name: string): Locator {
    return this.nodes().filter({ hasText: name });
  }

  viewSwitch(): Locator {
    return this.dialog().locator('mr-segmented-toggle');
  }

  legend(): Locator {
    return this.dialog().locator('mr-mesh-legend');
  }

  detail(): Locator {
    return this.dialog().locator('mr-mesh-detail');
  }

  async switchToConnections(): Promise<void> {
    await this.viewSwitch().getByRole('button', { name: /Connections|Conexões/ }).click();
  }

  async mentionSelected(): Promise<void> {
    await this.detail().getByRole('button', { name: /Mention|Mencionar/ }).click();
  }

  async openRoomDetails(): Promise<void> {
    await this.detail().getByRole('button', { name: /Room details|Detalhes da sala/ }).click();
  }

  async close(): Promise<void> {
    await this.dialog().locator('button.mr-btn--close').click();
  }
}
