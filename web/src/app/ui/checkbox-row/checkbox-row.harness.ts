import { ComponentHarness } from '@angular/cdk/testing';

export class CheckboxRowHarness extends ComponentHarness {
  static hostSelector = 'label[mrCheckboxRow]';

  async isChecked(): Promise<boolean> {
    return (await this.locatorFor('input[type="checkbox"]')()).getProperty<boolean>('checked');
  }

  async isDisabled(): Promise<boolean> {
    return (await this.locatorFor('input[type="checkbox"]')()).getProperty<boolean>('disabled');
  }

  async toggle(): Promise<void> {
    await (await this.locatorFor('input[type="checkbox"]')()).click();
  }
}
