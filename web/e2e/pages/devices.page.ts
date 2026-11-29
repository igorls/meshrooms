import { expect, type Locator, type Page } from '@playwright/test';

export class DevicesPageObject {
  readonly main: Locator;
  readonly heading: Locator;
  readonly enrolButton: Locator;
  readonly refreshButton: Locator;
  readonly filterCombobox: Locator;
  readonly machineCards: Locator;
  readonly offerRows: Locator;
  readonly enrolDialog: Locator;
  readonly enrolWords: Locator;
  readonly enrolCopyInput: Locator;
  readonly sessionPane: Locator;
  readonly promptTextarea: Locator;
  readonly sendPromptButton: Locator;
  readonly localSection: Locator;
  readonly localHarnessCombobox: Locator;
  readonly agentAppCards: Locator;

  constructor(private readonly page: Page) {
    this.main = page.locator('mr-devices-page');
    this.heading = this.main.getByRole('heading', { level: 1 });
    this.enrolButton = this.main.locator('header button').filter({ hasText: /Control a machine|Controlar uma máquina/ });
    this.refreshButton = this.main.getByRole('button', { name: /^(Refresh|Atualizar)$/ });
    this.filterCombobox = this.main.getByRole('combobox', { name: /^(Filter machines|Filtrar máquinas)$/ });
    this.machineCards = this.main.locator('mr-device-card');
    this.offerRows = this.main.locator('.mr-devices-page__offer-row');
    this.enrolDialog = page.locator('dialog[mrDialog]');
    this.enrolWords = this.enrolDialog.locator('.mr-word-grid__word');
    this.enrolCopyInput = this.enrolDialog.locator('mr-copy-field input');
    this.sessionPane = this.main.locator('mr-session-pane');
    this.promptTextarea = this.sessionPane.locator('textarea');
    this.sendPromptButton = this.sessionPane.getByRole('button', { name: /^(Send prompt|Enviar comando)$/ });
    this.localSection = this.main.locator('.mr-devices-page__local');
    this.localHarnessCombobox = this.localSection.getByRole('combobox', { name: /^(Local harness|Harness local)$/ });
    this.agentAppCards = this.localSection.locator('mr-agent-app-card');
  }

  async goto(origin: string, query?: { machine?: string; session?: string }): Promise<void> {
    const params = new URLSearchParams();
    if (query?.machine) params.set('machine', query.machine);
    if (query?.session) params.set('session', query.session);
    const qs = params.toString();
    await this.page.goto(`${origin}/devices${qs ? `?${qs}` : ''}`);
    await expect(this.heading).toBeVisible();
  }

  async openEnrolDialog(): Promise<void> {
    await this.enrolButton.click();
    await expect(this.enrolDialog).toBeVisible();
  }

  async selectFilter(optionName: string): Promise<void> {
    await this.filterCombobox.click();
    await this.page.getByRole('option', { name: optionName }).click();
  }

  async selectLocalHarness(optionName: string): Promise<void> {
    await this.localHarnessCombobox.click();
    await this.page.getByRole('option', { name: optionName }).click();
  }

  async sendPrompt(text: string): Promise<void> {
    await this.promptTextarea.fill(text);
    await this.sendPromptButton.click();
  }
}
