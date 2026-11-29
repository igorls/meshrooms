import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class DecisionsPage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-decision-list');
  }

  panel(): Locator {
    return this.page.locator('aside#browser-decisions');
  }

  closeButton(): Locator {
    return this.panel().getByRole('button', { name: /^(?:Close decisions|Fechar decisões)$/i });
  }

  cards(): Locator {
    return this.panel().locator('article[mrDecisionCard]');
  }

  card(question: string): Locator {
    return this.cards().filter({ hasText: new RegExp(escapeRegex(question)) }).first();
  }

  voteOption(question: string, optionLabel: string): Locator {
    return this.card(question).locator('button.mr-decision-card__vote', {
      hasText: new RegExp(escapeRegex(optionLabel)),
    });
  }

  turnIntoTaskButton(question: string): Locator {
    return this.card(question).getByRole('button', {
      name: /^(?:Turn into a task|Transformar em tarefa)$/i,
    });
  }
}
