import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class ThisWorkPage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-this-work');
  }

  coveringBackButton(): Locator {
    return this.root().locator('.mr-this-work__covering-back');
  }

  allWorkBackButton(): Locator {
    return this.root().locator('.mr-this-work__back');
  }

  groupHeadings(): Locator {
    return this.root().locator('.mr-work-list__group > h3');
  }

  workRow(keyOrTitle: string): Locator {
    const byKey = this.root().locator(`button.mr-work-row[data-work="${keyOrTitle}"]`);
    const byText = this.root()
      .locator('button.mr-work-row')
      .filter({ hasText: new RegExp(escapeRegex(keyOrTitle)) });
    return keyOrTitle.includes(':') ? byKey : byText.first();
  }

  allRows(): Locator {
    return this.root().locator('button.mr-work-row');
  }

  showAllTodoButton(): Locator {
    return this.root().locator('.mr-work-list__more');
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
