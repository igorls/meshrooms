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

  /** Whether this page is a touch screen: a message's actions are then a sheet behind a held press, not a hover bar. */
  async isTouch(): Promise<boolean> {
    return await this.page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  }

  /** Holds a message, as a finger would, until its actions rise as a sheet; returns the sheet. */
  async holdMessage(messageText: string | RegExp): Promise<Locator> {
    const row = this.messageByText(messageText).first();
    await row.evaluate(async el => {
      const box = el.getBoundingClientRect();
      const fire = (type: string, touches: readonly unknown[]): void => {
        const event = new Event(type, { bubbles: true });
        Object.defineProperty(event, 'touches', { value: touches });
        el.dispatchEvent(event);
      };
      fire('touchstart', [{ clientX: box.left + 40, clientY: box.top + 12 }]);
      await new Promise(resolve => setTimeout(resolve, 600));
      fire('touchend', []);
    });
    const sheet = this.page.locator('.mr-message-sheet');
    await sheet.waitFor({ state: 'visible' });
    return sheet;
  }

  /** Reply to a message: from its sheet on a touch screen, from its hover bar otherwise. */
  async reply(messageText: string | RegExp): Promise<void> {
    if (await this.isTouch()) {
      const sheet = await this.holdMessage(messageText);
      await sheet.getByRole('button', { name: /^(?:Reply|Responder)$/i }).click();
      return;
    }
    await this.messageByText(messageText).first().hover();
    await this.replyAction(messageText).click({ force: true });
  }

  /** Ask to delete a message (the inline confirmation follows): from its sheet on a touch screen. */
  async startDelete(messageText: string | RegExp): Promise<void> {
    if (await this.isTouch()) {
      const sheet = await this.holdMessage(messageText);
      await sheet.getByRole('button', { name: /^(?:Delete|Excluir)$/i }).click();
      return;
    }
    await this.messageByText(messageText).first().hover();
    await this.deleteAction(messageText).click({ force: true });
  }

  /** Add the first reaction to a message: a key of its sheet on a touch screen, the picker otherwise. */
  async reactFirst(messageText: string | RegExp): Promise<void> {
    if (await this.isTouch()) {
      const sheet = await this.holdMessage(messageText);
      await sheet.locator('.mr-message-sheet__emoji').first().click();
      return;
    }
    await this.messageByText(messageText).first().hover();
    await this.reactionPickerButton(messageText).click({ force: true });
    await this.reactionOptions().first().waitFor({ state: 'visible', timeout: 5_000 });
    await this.reactionOptions().first().click();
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
        ? /^(?:Focused|Focado|Humans & Outcomes|Outcomes|Pessoas e resultados|Humanos e resultados|Resultados)$/i
        : /^(?:Full stream|All|Fluxo completo|Tudo)$/i;
    return this.zoomSwitch().getByRole('button', { name: pattern });
  }

  findButton(): Locator {
    return this.page.locator('mr-room-header .find-toggle, mr-conversation .mr-conversation__find-btn');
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
