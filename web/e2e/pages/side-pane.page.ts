import type { Locator, Page } from '@playwright/test';
import type { WorkSectionName } from './room.page';

/** The Work panel: its first page, and one task, decision or message on its own. Its sections are panels of their own. */
export class SidePanePage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('#browser-work');
  }

  home(): Locator {
    return this.root().locator('mr-work-home');
  }

  sectionRows(): Locator {
    return this.home().locator('[data-work-section]');
  }

  sectionRow(section: WorkSectionName): Locator {
    return this.home().locator(`[data-work-section="${section}"]`);
  }

  /** The tasks someone is working on, at most three. */
  workingRow(title: string): Locator {
    return this.home().locator('[data-work-doing]').filter({ hasText: title });
  }

  closeButton(): Locator {
    return this.root().getByRole('button', { name: /^(?:Close Activity|Fechar Atividade)$/i });
  }
}
