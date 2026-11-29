import { ComponentHarness } from '@angular/cdk/testing';
import { ButtonHarness } from '../button/button.harness';

export class InlineConfirmHarness extends ComponentHarness {
  static hostSelector = 'mr-inline-confirm';

  async getMessage(): Promise<string> {
    return (await this.locatorFor('.mr-inline-confirm__message')()).text();
  }

  async cancel(): Promise<void> {
    const buttons = await this.locatorForAll(ButtonHarness)();
    await buttons[0].click();
  }

  async confirm(): Promise<void> {
    const buttons = await this.locatorForAll(ButtonHarness)();
    await buttons[1].click();
  }
}
