import { type Locator, type Page } from '@playwright/test';

/** The desktop app's agent apps page (/agent-apps). */
export class AgentAppsPageObject {
  readonly main: Locator;
  readonly heading: Locator;
  readonly cards: Locator;

  constructor(page: Page) {
    this.main = page.locator('mr-agent-apps-page');
    this.heading = this.main.getByRole('heading', { level: 1 });
    this.cards = this.main.locator('mr-agent-app-card');
  }

  /** An app's sessions fold; absent for an app that cannot list sessions. */
  sessionsFold(card: Locator): Locator {
    return card.locator('details').filter({ hasText: /Sessions on this computer|Sessões neste computador/ });
  }
}
