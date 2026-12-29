import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class ThisWorkPage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-this-work');
  }

  taskDetail(): Locator {
    return this.root().locator('mr-task-detail');
  }

  decisionDetail(): Locator {
    return this.root().locator('mr-decision-detail');
  }

  detailTitle(): Locator {
    return this.root().locator('mr-task-detail h3, mr-decision-detail h3').first();
  }

  statusToggleOption(label: string): Locator {
    return this.taskDetail()
      .locator('mr-segmented-toggle')
      .getByRole('button', { name: new RegExp(`^${escapeRegex(label)}$`) });
  }

  statusErrorNotice(): Locator {
    return this.taskDetail().locator('[mrNotice][role="alert"]');
  }

  showOnBoardButton(): Locator {
    return this.taskDetail().getByRole('button', {
      name: /^(?:Show on task board|Mostrar no quadro de tarefas)$/i,
    });
  }

  showInConversationButton(): Locator {
    return this.decisionDetail().getByRole('button', {
      name: /^(?:Show in conversation|Mostrar na conversa)$/i,
    });
  }
}
