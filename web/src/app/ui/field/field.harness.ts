import { ComponentHarness } from '@angular/cdk/testing';

export class FieldHarness extends ComponentHarness {
  static hostSelector = 'mr-field';

  async getLabelText(): Promise<string> {
    return (await (await this.locatorFor('.mr-field__label')()).text()).trim();
  }

  async getHintText(): Promise<string | null> {
    const el = await this.locatorForOptional('.mr-field__hint')();
    return el ? (await el.text()).trim() : null;
  }

  async getErrorText(): Promise<string | null> {
    const el = await this.locatorForOptional('.mr-field__error')();
    return el ? (await el.text()).trim() : null;
  }

  async isControlInvalid(): Promise<boolean> {
    const ctrl = await this.locatorFor('input, textarea, [role="combobox"]')();
    return (await ctrl.getAttribute('aria-invalid')) === 'true';
  }
}
