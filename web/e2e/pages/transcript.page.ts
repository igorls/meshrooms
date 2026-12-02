import type { Locator, Page } from '@playwright/test';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class TranscriptPage {
  constructor(private readonly page: Page) {}

  host(): Locator {
    return this.page.locator('mr-conversation');
  }

  scroller(): Locator {
    return this.page.locator('mr-transcript section[role="log"]');
  }

  rowByKey(key: string): Locator {
    return this.page.locator(`[data-testid="row-${key}"]`);
  }

  messageRows(): Locator {
    return this.page.locator('article[mrMessageRow]');
  }

  messageByText(text: string | RegExp): Locator {
    const matcher = typeof text === 'string' ? new RegExp(escapeRegex(text)) : text;
    return this.messageRows().filter({ hasText: matcher });
  }

  replyAction(messageText: string | RegExp): Locator {
    return this.messageByText(messageText)
      .first()
      .getByRole('button', { name: /Reply|Responder/i });
  }

  deleteAction(messageText: string | RegExp): Locator {
    return this.messageByText(messageText)
      .first()
      .getByRole('button', { name: /Delete|Excluir/i });
  }

  confirmDeleteButton(): Locator {
    return this.page
      .locator('mr-inline-confirm')
      .getByRole('button', { name: /^(?:Delete|Excluir)$/i });
  }

  reactionPickerButton(messageText: string | RegExp): Locator {
    return this.messageByText(messageText)
      .first()
      .locator('mr-reaction-picker button.mr-reaction-picker__trigger');
  }

  reactionOptions(): Locator {
    return this.page.locator('button.mr-reaction-picker__option');
  }

  reactionChips(messageText: string | RegExp): Locator {
    return this.messageByText(messageText).first().locator('.mr-message__reaction');
  }

  imageThumbButton(messageText: string | RegExp): Locator {
    return this.messageByText(messageText).first().locator('button.mr-attachments__image');
  }

  decisionCards(): Locator {
    return this.page.locator('mr-decision-row article.mr-decision-card');
  }

  decisionByQuestion(question: string | RegExp): Locator {
    const matcher = typeof question === 'string' ? new RegExp(escapeRegex(question)) : question;
    return this.decisionCards().filter({ hasText: matcher });
  }

  stacks(): Locator {
    return this.page.locator('mr-response-stack');
  }

  folds(): Locator {
    return this.page.locator('mr-events-fold');
  }

  historyAnchorButton(): Locator {
    return this.page.locator('mr-history-anchor button');
  }

  historyNotes(): Locator {
    return this.page.locator('mr-history-note');
  }

  claimNotes(): Locator {
    return this.page.locator('mr-claim-note');
  }

  threadPauseNotes(): Locator {
    return this.page.locator('mr-thread-pause-note');
  }

  unreadDivider(): Locator {
    return this.page.locator('mr-unread-divider');
  }

  pauseBanner(): Locator {
    return this.page.locator('mr-pause-banner');
  }

  zoomSwitch(): Locator {
    return this.page.locator('mr-zoom-switch');
  }

  zoomOption(mode: 'focused' | 'full'): Locator {
    const pattern =
      mode === 'focused'
        ? /^(?:Humans & Outcomes|Outcomes|Humanos e resultados|Resultados)$/i
        : /^(?:Full stream|All|Fluxo completo|Tudo)$/i;
    return this.zoomSwitch().getByRole('button', { name: pattern });
  }

  findButton(): Locator {
    return this.page.locator('mr-conversation .mr-conversation__find-btn');
  }

  /** Opens Find the way the layout offers it: the button over the conversation, or the room actions menu on a phone. */
  async openFind(): Promise<void> {
    const button = this.findButton();
    if (await button.isVisible()) {
      await button.click();
      return;
    }
    await this.page.locator('mr-room-actions-menu button[mrMenuTrigger]').click();
    const menu = this.page.getByRole('menu');
    await menu.locator('button[value="find"]').click();
    // The menu fades out; it is gone before anything measures the page.
    await menu.waitFor({ state: 'detached' });
  }

  findBar(): Locator {
    return this.page.locator('mr-find-bar');
  }

  findInput(): Locator {
    return this.findBar().locator('input[type="search"]');
  }

  findStatus(): Locator {
    return this.findBar().locator('[role="status"]');
  }

  findNextButton(): Locator {
    return this.findBar().getByRole('button', { name: /Next match|Próximo resultado/i });
  }

  findPrevButton(): Locator {
    return this.findBar().getByRole('button', { name: /Previous match|Resultado anterior/i });
  }

  findCloseButton(): Locator {
    return this.findBar().getByRole('button', { name: /Close find|Fechar busca/i });
  }

  newMessagesPill(): Locator {
    return this.page.locator('.mr-transcript__new-pill');
  }

  liveAnnouncer(): Locator {
    return this.page.locator('.mr-live-announcer');
  }

  dropOverlay(): Locator {
    return this.page.locator('.mr-drop-overlay');
  }
}
