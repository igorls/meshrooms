import { ComponentHarness } from '@angular/cdk/testing';

export class DisclosureHarness extends ComponentHarness {
  static hostSelector = 'details[mrDisclosure]';

  async isOpen(): Promise<boolean> {
    return (await this.host()).getProperty<boolean>('open');
  }

  async toggle(): Promise<void> {
    await (await this.locatorFor('summary')()).click();
  }

  async getSummaryText(): Promise<string> {
    return (await (await this.locatorFor('summary')()).text()).trim();
  }
}
