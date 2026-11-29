import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class ComposerCoreHarness extends ComponentHarness {
  static hostSelector = 'mr-composer-core';

  async getTextarea(): Promise<TestElement> {
    return this.locatorFor('textarea')();
  }

  async getSendButton(): Promise<TestElement> {
    return this.locatorFor('button[type="submit"]')();
  }

  async getValue(): Promise<string> {
    return (await this.getTextarea()).getProperty<string>('value');
  }

  async setValue(value: string): Promise<void> {
    const ta = await this.getTextarea();
    await ta.setInputValue(value);
    await ta.dispatchEvent('input');
  }

  async send(): Promise<void> {
    await (await this.getSendButton()).click();
  }
}
