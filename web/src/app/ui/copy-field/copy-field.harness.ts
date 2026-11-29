import { ComponentHarness } from '@angular/cdk/testing';
import { ButtonHarness } from '../button/button.harness';

export class CopyFieldHarness extends ComponentHarness {
  static hostSelector = 'mr-copy-field';

  async getValue(): Promise<string> {
    return (await this.locatorFor('input')()).getProperty<string>('value');
  }

  async getButtonText(): Promise<string> {
    return (await (await this.locatorFor(ButtonHarness)()).getText()).trim();
  }

  async clickCopy(): Promise<void> {
    await (await this.locatorFor(ButtonHarness)()).click();
  }
}
