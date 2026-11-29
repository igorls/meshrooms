import { ComponentHarness } from '@angular/cdk/testing';

export class EmptyStateHarness extends ComponentHarness {
  static hostSelector = 'mr-empty-state';

  async getTitleText(): Promise<string> {
    return (await (await this.locatorFor('.mr-empty-state__title')()).text()).trim();
  }

  async getBodyText(): Promise<string> {
    return (await (await this.locatorFor('.mr-empty-state__body')()).text()).trim();
  }

  async hasIcon(): Promise<boolean> {
    return (await this.locatorForOptional('.mr-empty-state__icon')()) !== null;
  }
}
