import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class BoardPage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-task-board');
  }

  closeButton(): Locator {
    return this.root().getByRole('button', { name: /^(?:Close tasks|Fechar tarefas)$/i });
  }

  newTaskInput(): Locator {
    return this.root().locator('.mr-task-board__input');
  }

  addTaskButton(): Locator {
    return this.root().locator('.mr-task-board__add button[type="submit"]');
  }

  filterToggleOption(label: string): Locator {
    return this.root().locator('.mr-task-board__filters mr-segmented-toggle button', {
      hasText: new RegExp(escapeRegex(label)),
    });
  }

  agentFilterSelect(): Locator {
    return this.root().locator('.mr-task-board__agent-filter mr-select');
  }

  taskCards(): Locator {
    return this.root().locator('li[mrTaskCard]');
  }

  taskCard(title: string): Locator {
    return this.taskCards().filter({ hasText: new RegExp(escapeRegex(title)) }).first();
  }

  /** The card's button that moves the task to its next status. */
  advanceButton(title: string): Locator {
    return this.taskCard(title).locator('.mr-task-card__advance');
  }

  doneFold(): Locator {
    return this.root().locator('button.mr-task-board__disclosure');
  }

  resizeHandle(): Locator {
    return this.page.locator('[mrResizeHandle]');
  }
}
